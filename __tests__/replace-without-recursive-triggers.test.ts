/**
 * `PRAGMA recursive_triggers` に頼らずに、競合解決の `REPLACE` が消した行を記録する
 * （設計書 §3.4.1、issue #45）。
 *
 * 同じ操作を、設定が ON の接続と OFF の接続で行い、記録の結果が同じになることを確かめる。
 * ON の接続では SQLite が置き換えの削除で削除のトリガーを発火させる。これが、これまでの正しい結果である。
 *
 * 比べるもの:
 * - ユーザーテーブルの行
 * - `_sns_rows_<表>` の行の版（lamport を除く。外部キーの連鎖があると、子と親を記録する順が違う）
 * - `_tombstone` の削除の版（同じく lamport と、実行した時刻 `deletedAt` を除く）
 * - `_changelog` に載った (表, 主キー, 操作)
 *
 * 行の時刻は現在より先にしてあるので、削除の版の時刻は実行した時刻によらない。
 */
import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'
import { createRowsTables, rowsTableName } from '../src/rows/schema'
import { createRowsTriggers } from '../src/rows/triggers'

const INSTANCE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const T1 = '2099-01-01T00:00:00.000Z'
const T2 = '2099-01-02T00:00:00.000Z'

interface Scenario {
  /** 表を作る文 */
  schema: string[]
  /** 同期する表 */
  tables: string[]
  /** 操作の前の行（設定が ON の接続で書く） */
  setup: string[]
  /** 比べる操作 */
  act: string[]
  /** 削除の版が書かれるはずの (表, 主キー) */
  deleted: [string, string][]
}

type Row = Record<string, unknown>

function snapshot(db: Database.Database, tables: string[]) {
  const user: Record<string, Row[]> = {}
  const rows: Record<string, Row[]> = {}
  for (const table of tables) {
    user[table] = db
      .prepare(`SELECT * FROM "${table}" ORDER BY 1`)
      .all() as Row[]
    rows[table] = (
      db
        .prepare(`SELECT * FROM "${rowsTableName(table)}" ORDER BY 1`)
        .all() as Row[]
    ).map(({ _sns_lamport: _, ...rest }) => rest)
  }
  const tombstones = db
    .prepare(
      `SELECT tableName, recordId, _sns_ts, _sns_instance FROM _tombstone
        ORDER BY tableName, recordId`
    )
    .all()
  const changelog = db
    .prepare(
      `SELECT tableName, recordId, operation FROM _changelog
        ORDER BY tableName, recordId, operation`
    )
    .all()
  return { user, rows, tombstones, changelog }
}

function run(scenario: Scenario, recursive: boolean) {
  const db = new Database(':memory:')
  try {
    db.pragma('foreign_keys = ON')
    for (const statement of scenario.schema) db.exec(statement)
    const specs = scenario.tables.map((name) => ({ name }))
    createRowsTables(db, specs, INSTANCE)
    createRowsTriggers(db, specs)
    db.pragma('recursive_triggers = ON')
    for (const statement of scenario.setup) db.exec(statement)
    db.pragma(`recursive_triggers = ${recursive ? 'ON' : 'OFF'}`)
    for (const statement of scenario.act) {
      try {
        db.exec(statement)
      } catch {
        // 衝突で失敗する文も、失敗したことまで含めて ON と OFF で同じかを比べる
      }
    }
    return snapshot(db, scenario.tables)
  } finally {
    db.close()
  }
}

function check(scenario: Scenario): void {
  const on = run(scenario, true)
  const off = run(scenario, false)
  expect(off).toEqual(on)
  const tombstoned = on.tombstones.map((row) => {
    const { tableName, recordId } = row as {
      tableName: string
      recordId: string
    }
    return [tableName, recordId]
  })
  for (const key of scenario.deleted) expect(tombstoned).toContainEqual(key)
}

const P = `CREATE TABLE p (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT UNIQUE,
  updatedAt TEXT NOT NULL
)`
const P_ROWS = [
  `INSERT INTO p VALUES ('a', 'x', '${T1}')`,
  `INSERT INTO p VALUES ('b', 'y', '${T1}')`,
]

describe('REPLACE が消した行を、recursive_triggers によらず記録する', () => {
  it('主キーが同じ行を置き換える', () => {
    check({
      schema: [P],
      tables: ['p'],
      setup: P_ROWS,
      act: [`INSERT OR REPLACE INTO p VALUES ('a', 'x2', '${T2}')`],
      deleted: [['p', 'a']],
    })
  })

  it('UNIQUE で衝突する別の主キーの行を消す', () => {
    check({
      schema: [P],
      tables: ['p'],
      setup: P_ROWS,
      act: [`INSERT OR REPLACE INTO p VALUES ('z', 'x', '${T2}')`],
      deleted: [['p', 'a']],
    })
  })

  it('主キーと UNIQUE で別々の行に衝突すると、両方を消す', () => {
    check({
      schema: [P],
      tables: ['p'],
      setup: P_ROWS,
      act: [`REPLACE INTO p VALUES ('a', 'y', '${T2}')`],
      deleted: [
        ['p', 'a'],
        ['p', 'b'],
      ],
    })
  })

  it('複数の行を書く文でも、行ごとに記録する', () => {
    check({
      schema: [P],
      tables: ['p'],
      setup: P_ROWS,
      act: [
        `INSERT OR REPLACE INTO p VALUES ('m', 'x', '${T2}'), ('n', 'y', '${T2}'), ('o', 'x', '${T2}')`,
      ],
      deleted: [
        ['p', 'a'],
        ['p', 'b'],
        ['p', 'm'],
      ],
    })
  })

  it('スキーマの ON CONFLICT REPLACE で、素の INSERT が消した行', () => {
    check({
      schema: [
        `CREATE TABLE q (
          id TEXT PRIMARY KEY NOT NULL,
          code TEXT UNIQUE ON CONFLICT REPLACE,
          updatedAt TEXT NOT NULL
        )`,
      ],
      tables: ['q'],
      setup: [`INSERT INTO q VALUES ('a', 'c1', '${T1}')`],
      act: [`INSERT INTO q VALUES ('b', 'c1', '${T2}')`],
      deleted: [['q', 'a']],
    })
  })

  it('UPDATE OR REPLACE が消した行', () => {
    check({
      schema: [P],
      tables: ['p'],
      setup: P_ROWS,
      act: [
        `UPDATE OR REPLACE p SET name = 'y', updatedAt = '${T2}' WHERE id = 'a'`,
      ],
      deleted: [['p', 'b']],
    })
  })

  it('UPDATE OR REPLACE で主キーを既にある値へ変える', () => {
    check({
      schema: [P],
      tables: ['p'],
      setup: P_ROWS,
      act: [
        `UPDATE OR REPLACE p SET id = 'b', updatedAt = '${T2}' WHERE id = 'a'`,
      ],
      deleted: [
        ['p', 'a'],
        ['p', 'b'],
      ],
    })
  })

  it('INSERT OR IGNORE と ON CONFLICT DO UPDATE は、消していない行を記録しない（試すこと2）', () => {
    check({
      schema: [P],
      tables: ['p'],
      setup: P_ROWS,
      act: [
        `INSERT OR IGNORE INTO p VALUES ('z', 'x', '${T2}')`,
        `INSERT INTO p VALUES ('a', 'q', '${T2}') ON CONFLICT (id) DO UPDATE SET updatedAt = excluded.updatedAt`,
        `INSERT INTO p VALUES ('a', 'q', '${T2}')`,
        `INSERT INTO p VALUES ('c', 'w', '${T2}')`,
        `UPDATE p SET updatedAt = '${T2}' WHERE id = 'b'`,
      ],
      deleted: [],
    })
  })

  it('ON CONFLICT DO UPDATE の更新が UNIQUE で衝突して失敗しても、何も記録しない', () => {
    check({
      schema: [P],
      tables: ['p'],
      setup: P_ROWS,
      act: [
        `INSERT INTO p VALUES ('a', 'q', '${T2}') ON CONFLICT (id) DO UPDATE SET name = 'y'`,
        `INSERT INTO p VALUES ('c', 'w', '${T2}')`,
      ],
      deleted: [],
    })
  })

  it('外部キーの ON DELETE で消える子行も、同じに記録する（試すこと4）', () => {
    check({
      schema: [
        P,
        `CREATE TABLE c (
          id TEXT PRIMARY KEY NOT NULL,
          pid TEXT REFERENCES p(id) ON DELETE CASCADE,
          updatedAt TEXT NOT NULL
        )`,
        `CREATE TABLE s (
          id TEXT PRIMARY KEY NOT NULL,
          pid TEXT REFERENCES p(id) ON DELETE SET NULL,
          updatedAt TEXT NOT NULL
        )`,
      ],
      tables: ['p', 'c', 's'],
      setup: [
        ...P_ROWS,
        `INSERT INTO c VALUES ('c1', 'a', '${T1}')`,
        `INSERT INTO s VALUES ('s1', 'a', '${T1}')`,
      ],
      act: [`INSERT OR REPLACE INTO p VALUES ('z', 'x', '${T2}')`],
      deleted: [
        ['p', 'a'],
        ['c', 'c1'],
      ],
    })
  })

  it('自分の表を指す外部キーの連鎖で消える行も、二重に記録しない', () => {
    check({
      schema: [
        `CREATE TABLE tree (
          id TEXT PRIMARY KEY NOT NULL,
          name TEXT UNIQUE,
          parentId TEXT REFERENCES tree(id) ON DELETE CASCADE,
          updatedAt TEXT NOT NULL
        )`,
      ],
      tables: ['tree'],
      setup: [
        `INSERT INTO tree VALUES ('r', 'root', NULL, '${T1}')`,
        `INSERT INTO tree VALUES ('k', 'kid', 'r', '${T1}')`,
      ],
      act: [`INSERT OR REPLACE INTO tree VALUES ('n', 'root', NULL, '${T2}')`],
      deleted: [
        ['tree', 'r'],
        ['tree', 'k'],
      ],
    })
  })

  it('統合で後ろに隠れている主キーにも削除の版を書く（試すこと4）', () => {
    check({
      schema: [P],
      tables: ['p'],
      setup: [
        ...P_ROWS,
        // 他のクライアントから届いて、a の後ろに隠れている h
        `INSERT INTO "_sns_rows_p" (id, name, updatedAt, _sns_ts, _sns_lamport, _sns_instance)
           VALUES ('h', 'x', '${T1}', '${T1}', 1, '${'b'.repeat(32)}')`,
        `INSERT INTO _sns_hidden (tableName, trueId, winnerId) VALUES ('p', 'h', 'a')`,
      ],
      act: [`INSERT OR REPLACE INTO p VALUES ('z', 'x', '${T2}')`],
      deleted: [
        ['p', 'a'],
        ['p', 'h'],
      ],
    })
  })

  it('部分索引は、両方の行が条件を満たすときだけ衝突とする（試すこと5）', () => {
    check({
      schema: [
        `CREATE TABLE r (
          id TEXT PRIMARY KEY NOT NULL,
          name TEXT,
          active INTEGER NOT NULL,
          updatedAt TEXT NOT NULL
        )`,
        `CREATE UNIQUE INDEX r_active_name ON r (name) WHERE active = 1`,
      ],
      tables: ['r'],
      setup: [
        `INSERT INTO r VALUES ('a', 'x', 1, '${T1}')`,
        `INSERT INTO r VALUES ('b', 'y', 0, '${T1}')`,
      ],
      act: [
        `INSERT OR REPLACE INTO r VALUES ('c', 'y', 1, '${T2}')`,
        `INSERT OR REPLACE INTO r VALUES ('d', 'x', 0, '${T2}')`,
        `INSERT OR REPLACE INTO r VALUES ('e', 'x', 1, '${T2}')`,
      ],
      deleted: [['r', 'a']],
    })
  })

  it('式の索引と照合順序のある UNIQUE（試すこと5）', () => {
    check({
      schema: [
        `CREATE TABLE e (
          id TEXT PRIMARY KEY NOT NULL,
          name TEXT,
          code TEXT COLLATE NOCASE UNIQUE,
          tag TEXT,
          updatedAt TEXT NOT NULL
        )`,
        `CREATE UNIQUE INDEX e_lower ON e (lower(trim("name")) DESC)`,
        `CREATE UNIQUE INDEX e_tag ON e (tag COLLATE NOCASE)`,
      ],
      tables: ['e'],
      setup: [
        `INSERT INTO e VALUES ('a', 'Ann', 'K1', 't1', '${T1}')`,
        `INSERT INTO e VALUES ('b', 'Bob', 'K2', 't2', '${T1}')`,
        `INSERT INTO e VALUES ('c', 'Cy', 'K3', 't3', '${T1}')`,
      ],
      act: [
        `INSERT OR REPLACE INTO e VALUES ('x', ' ann ', 'z1', 'z1', '${T2}')`,
        `INSERT OR REPLACE INTO e VALUES ('y', 'other', 'k2', 'z2', '${T2}')`,
        `INSERT OR REPLACE INTO e VALUES ('w', 'more', 'z3', 'T3', '${T2}')`,
      ],
      deleted: [
        ['e', 'a'],
        ['e', 'b'],
        ['e', 'c'],
      ],
    })
  })

  it('NULL は UNIQUE で重複しないので、消さない', () => {
    check({
      schema: [P],
      tables: ['p'],
      setup: [`INSERT INTO p VALUES ('a', NULL, '${T1}')`],
      act: [`INSERT OR REPLACE INTO p VALUES ('b', NULL, '${T2}')`],
      deleted: [],
    })
  })

  it('生成列の UNIQUE と WITHOUT ROWID の表', () => {
    check({
      schema: [
        `CREATE TABLE g (
          id TEXT PRIMARY KEY NOT NULL,
          name TEXT,
          folded TEXT GENERATED ALWAYS AS (lower(name)) VIRTUAL UNIQUE,
          updatedAt TEXT NOT NULL
        ) WITHOUT ROWID`,
      ],
      tables: ['g'],
      setup: [
        `INSERT INTO g (id, name, updatedAt) VALUES ('a', 'Ann', '${T1}')`,
      ],
      act: [
        `INSERT OR REPLACE INTO g (id, name, updatedAt) VALUES ('b', 'ANN', '${T2}')`,
      ],
      deleted: [['g', 'a']],
    })
  })

  it('列の名前を変えたあとも、トリガーは壊れずに記録する', () => {
    check({
      schema: [
        P,
        `CREATE UNIQUE INDEX p_upper ON p (upper(name)) WHERE name IS NOT NULL`,
      ],
      tables: ['p'],
      setup: [...P_ROWS, `ALTER TABLE p RENAME COLUMN name TO title`],
      act: [
        `INSERT OR REPLACE INTO p (id, title, updatedAt) VALUES ('z', 'X', '${T2}')`,
      ],
      deleted: [['p', 'a']],
    })
  })
})
