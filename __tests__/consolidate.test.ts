import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import Database from 'better-sqlite3'
import { consolidate, setupSync, SyncInstance } from '../src/index'

/**
 * NAS 上のコピーを1つの DB にまとめる（issue #47）。
 */
describe('consolidate', () => {
  let testDir: string
  let nasDir: string
  const opened: SyncInstance[] = []

  const SCHEMA = `CREATE TABLE notes (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  )`

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sns-consolidate-'))
    nasDir = path.join(testDir, 'nas')
  })

  afterEach(async () => {
    for (const instance of opened.splice(0)) await instance.close()
    fs.rmSync(testDir, { recursive: true, force: true })
  })

  const createDb = (file: string, schema = SCHEMA): string => {
    const dbPath = path.join(testDir, file)
    const db = new Database(dbPath)
    db.exec(schema)
    db.close()
    return dbPath
  }

  const write = (dbPath: string, sql: string): void => {
    const db = new Database(dbPath)
    try {
      db.exec(sql)
    } finally {
      db.close()
    }
  }

  const client = (file: string, clientId: string, schema = SCHEMA) => {
    const dbPath = createDb(file, schema)
    const instance = setupSync({
      dbPath,
      nasPath: nasDir,
      clientId,
      intervalMs: 3_600_000,
    })
    opened.push(instance)
    return { dbPath, instance }
  }

  const titles = (dbPath: string): [string, string][] => {
    const db = new Database(dbPath, { readonly: true })
    try {
      return (
        db.prepare(`SELECT id, title FROM notes ORDER BY id`).all() as {
          id: string
          title: string
        }[]
      ).map((row) => [row.id, row.title])
    } finally {
      db.close()
    }
  }

  const objects = (dbPath: string): string[] => {
    const db = new Database(dbPath, { readonly: true })
    try {
      return (
        db
          .prepare(
            `SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger', 'view') AND substr(name, 1, 7) <> 'sqlite_' ORDER BY name`
          )
          .all() as { name: string }[]
      ).map((row) => row.name)
    } finally {
      db.close()
    }
  }

  it('全部のコピーを1つにまとめ、NAS には何も置かない', async () => {
    const a = client('a.sqlite', 'a')
    const b = client('b.sqlite', 'b')
    write(
      a.dbPath,
      `INSERT INTO notes VALUES ('n1', 'a の行', '2026-01-01T00:00:00.000Z');
       INSERT INTO notes VALUES ('n2', '消す行', '2026-01-01T00:00:00.000Z')`
    )
    await a.instance.syncNow()
    await b.instance.syncNow()
    write(
      b.dbPath,
      `INSERT INTO notes VALUES ('n3', 'b の行', '2026-01-02T00:00:00.000Z');
       DELETE FROM notes WHERE id = 'n2';
       UPDATE notes SET title = 'b が直した', updatedAt = '2026-01-03T00:00:00.000Z' WHERE id = 'n1'`
    )
    // b はまだ同期していないので、b の変更は b のコピーにしか無い
    await b.instance.syncNow()
    const nasBefore = fs.readdirSync(nasDir).sort()

    const target = createDb('merged.sqlite')
    const result = await consolidate({ dbPath: target, nasPath: nasDir })

    expect(titles(target)).toEqual([
      ['n1', 'b が直した'],
      ['n3', 'b の行'],
    ])
    expect(result.clientsSynced).toBe(2)
    expect(result.removedSyncTables).toBe(false)
    expect(fs.readdirSync(nasDir).sort()).toEqual(nasBefore)
    expect(objects(target)).toContain('_sns_rows_notes')
  })

  it('removeSyncTables なら、まとめたあとに同期の仕組みを取り除く', async () => {
    const a = client('a.sqlite', 'a')
    write(
      a.dbPath,
      `INSERT INTO notes VALUES ('n1', 'a の行', '2026-01-01T00:00:00.000Z')`
    )
    await a.instance.syncNow()

    const target = createDb('merged.sqlite')
    const result = await consolidate({
      dbPath: target,
      nasPath: nasDir,
      removeSyncTables: true,
    })
    expect(result.removedSyncTables).toBe(true)
    expect(titles(target)).toEqual([['n1', 'a の行']])
    expect(objects(target)).toEqual(['notes'])
  })

  it('読めないコピーがあれば、removeSyncTables でも同期の仕組みを残す', async () => {
    const a = client('a.sqlite', 'a')
    write(
      a.dbPath,
      `INSERT INTO notes VALUES ('n1', 'a の行', '2026-01-01T00:00:00.000Z')`
    )
    await a.instance.syncNow()
    // 書き込み途中か壊れたコピー。そのクライアントの行は、まとめた DB に入らない
    fs.writeFileSync(path.join(nasDir, 'client-broken.sqlite'), 'not a db')

    const target = createDb('merged.sqlite')
    const result = await consolidate({
      dbPath: target,
      nasPath: nasDir,
      removeSyncTables: true,
    })
    expect(result.warnings.map((entry) => entry.code)).toContain(
      'remoteUnreadable'
    )
    expect(result.removedSyncTables).toBe(false)
    expect(titles(target)).toEqual([['n1', 'a の行']])
    expect(objects(target)).toContain('_sns_rows_notes')
  })

  it('まとめ先にあった行も1つのクライアントの内容としてまとめ、繰り返しても全部を読む', async () => {
    const a = client('a.sqlite', 'a')
    write(
      a.dbPath,
      `INSERT INTO notes VALUES ('n1', 'a の行', '2026-01-01T00:00:00.000Z')`
    )
    await a.instance.syncNow()

    const target = createDb('merged.sqlite')
    write(
      target,
      `INSERT INTO notes VALUES ('t1', 'まとめ先の行', '2026-01-01T00:00:00.000Z')`
    )
    await consolidate({ dbPath: target, nasPath: nasDir })
    expect(titles(target)).toEqual([
      ['n1', 'a の行'],
      ['t1', 'まとめ先の行'],
    ])

    // まとめ先で消した行は、次にまとめても消えたままになる
    write(target, `DELETE FROM notes WHERE id = 't1'`)
    write(
      a.dbPath,
      `INSERT INTO notes VALUES ('n2', 'あとの行', '2026-01-02T00:00:00.000Z')`
    )
    await a.instance.syncNow()
    await consolidate({ dbPath: target, nasPath: nasDir })
    expect(titles(target)).toEqual([
      ['n1', 'a の行'],
      ['n2', 'あとの行'],
    ])
  })

  it('スキーマのバージョンが違うコピーは取り込まず、skippedRemotes に返す', async () => {
    const a = client('a.sqlite', 'a')
    const other = client(
      'other.sqlite',
      'other',
      `CREATE TABLE notes (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        extra TEXT,
        updatedAt TEXT NOT NULL
      )`
    )
    write(
      a.dbPath,
      `INSERT INTO notes VALUES ('n1', 'a の行', '2026-01-01T00:00:00.000Z')`
    )
    write(
      other.dbPath,
      `INSERT INTO notes VALUES ('o1', '形の違う行', NULL, '2026-01-01T00:00:00.000Z')`
    )
    await a.instance.syncNow()
    await other.instance.syncNow()

    const target = createDb('merged.sqlite')
    const result = await consolidate({ dbPath: target, nasPath: nasDir })
    expect(titles(target)).toEqual([['n1', 'a の行']])
    expect(result.skippedRemotes.map((entry) => entry.clientId)).toEqual([
      'other',
    ])
  })

  it('nasPath のフォルダが無ければ例外にし、フォルダを作らない', async () => {
    const target = createDb('merged.sqlite')
    const missing = path.join(testDir, 'not-mounted')
    await expect(
      consolidate({ dbPath: target, nasPath: missing })
    ).rejects.toThrow(/nasPath/)
    expect(fs.existsSync(missing)).toBe(false)
  })
})
