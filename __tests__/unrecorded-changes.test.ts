import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import Database from 'better-sqlite3'
import { setupSync, SyncResult } from '../src/index'

/**
 * 記録できなかった変更（`docs/principles.md` 付則5、issue #43）。
 *
 * アプリケーションが `close()` してユーザーテーブルを作り直すと、トリガーも一緒に消える。
 * 次の `setupSync` までの変更は記録されない。次の同期は、ライブラリが最後に把握していた
 * ユーザーテーブルの内容と今の内容との差を、アプリケーションの変更として記録する。
 *
 * どの場面も、クライアント a が表を作り直し、クライアント b がその結果を受け取る。
 */

type Row = Record<string, unknown>

let clock = Date.parse('2026-01-01T00:00:00.000Z')
/** 書き込むたびに1秒進む時刻 */
const now = (): string => new Date((clock += 1000)).toISOString()

describe('記録できなかった変更（付則5）', () => {
  let testDir: string
  let nasDir: string
  let pathA: string
  let pathB: string

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sns-unrecorded-'))
    nasDir = path.join(testDir, 'nas')
    pathA = path.join(testDir, 'a.sqlite')
    pathB = path.join(testDir, 'b.sqlite')
  })

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true })
  })

  /** 2つのクライアントの DB を同じスキーマで作る */
  const createBoth = (ddl: string): void => {
    for (const dbPath of [pathA, pathB]) {
      const db = new Database(dbPath)
      db.pragma('journal_mode = WAL')
      db.exec(ddl)
      db.close()
    }
  }

  /** アプリケーションの接続で書く */
  const write = (dbPath: string, fn: (db: Database.Database) => void): void => {
    const db = new Database(dbPath)
    db.pragma('recursive_triggers = ON')
    db.pragma('foreign_keys = ON')
    try {
      fn(db)
    } finally {
      db.close()
    }
  }

  const read = (dbPath: string, sql: string): Row[] => {
    const db = new Database(dbPath, { readonly: true })
    try {
      return db.prepare(sql).all() as Row[]
    } finally {
      db.close()
    }
  }

  const open = (dbPath: string, clientId: string) =>
    setupSync({ dbPath, nasPath: nasDir, clientId })

  /** a と b を交互に同期する。2周で一致するので、余裕を見て3周 */
  const syncRounds = async (
    a: ReturnType<typeof open>,
    b: ReturnType<typeof open>
  ): Promise<void> => {
    for (let round = 0; round < 3; round += 1) {
      await a.syncNow()
      await b.syncNow()
    }
  }

  /**
   * a を閉じ、トリガーの無い間に `migrate` を行い、a を開き直して同期する。
   * b は開いたまま同期する。
   *
   * @returns a が開き直したあと最初の同期の結果
   */
  const recreateOnA = async (
    a: ReturnType<typeof open>,
    b: ReturnType<typeof open>,
    migrate: (db: Database.Database) => void
  ): Promise<{ first: SyncResult; a: ReturnType<typeof open> }> => {
    await a.close()
    const db = new Database(pathA)
    db.pragma('recursive_triggers = ON')
    try {
      // 外部キーを止めて作り直すのは、README の制限事項 10 の手順と同じ
      db.pragma('foreign_keys = OFF')
      db.exec('BEGIN')
      migrate(db)
      db.exec('COMMIT')
    } finally {
      db.close()
    }
    const reopened = open(pathA, 'a')
    const first = await reopened.syncNow()
    await syncRounds(reopened, b)
    return { first, a: reopened }
  }

  /** 表 t を、列を変えずに作り直す */
  const rebuildT = (db: Database.Database, ddl: string, copy: string): void => {
    db.exec(`CREATE TABLE t_new ${ddl}`)
    db.exec(copy)
    db.exec(`DROP TABLE t`)
    db.exec(`ALTER TABLE t_new RENAME TO t`)
  }

  const T_COLUMNS = `(id TEXT PRIMARY KEY NOT NULL, v TEXT, updatedAt TEXT NOT NULL)`

  it('列を変えずに作り直した間の DELETE・UPDATE・INSERT が記録され、相手に届く', async () => {
    createBoth(`CREATE TABLE t ${T_COLUMNS}`)
    let a = open(pathA, 'a')
    const b = open(pathB, 'b')
    write(pathA, (db) => {
      db.prepare(`INSERT INTO t VALUES ('1', 'x', ?)`).run(now())
      db.prepare(`INSERT INTO t VALUES ('2', 'y', ?)`).run(now())
    })
    await syncRounds(a, b)

    const result = await recreateOnA(a, b, (db) => {
      rebuildT(db, T_COLUMNS, `INSERT INTO t_new SELECT * FROM t`)
      db.prepare(`DELETE FROM t WHERE id = '2'`).run()
      db.prepare(`UPDATE t SET v = 'x2', updatedAt = ? WHERE id = '1'`).run(
        now()
      )
      db.prepare(`INSERT INTO t VALUES ('3', 'z', ?)`).run(now())
    })
    a = result.a

    const expected = [
      { id: '1', v: 'x2' },
      { id: '3', v: 'z' },
    ]
    expect(read(pathA, `SELECT id, v FROM t ORDER BY id`)).toEqual(expected)
    expect(read(pathB, `SELECT id, v FROM t ORDER BY id`)).toEqual(expected)
    expect(result.first.warnings.length).toBeGreaterThan(0)
    await a.close()
    await b.close()
  })

  it('列を足して作り直した間の DELETE も記録される', async () => {
    createBoth(`CREATE TABLE t ${T_COLUMNS}`)
    let a = open(pathA, 'a')
    const b = open(pathB, 'b')
    write(pathA, (db) => {
      db.prepare(`INSERT INTO t VALUES ('1', 'x', ?)`).run(now())
      db.prepare(`INSERT INTO t VALUES ('2', 'y', ?)`).run(now())
    })
    await syncRounds(a, b)
    // b も同じ移行を行う（全クライアントで同じスキーマ。README の「利用者が守ること」7）
    await b.close()

    const result = await recreateOnA(a, open(pathB, 'b'), (db) => {
      rebuildT(
        db,
        `(id TEXT PRIMARY KEY NOT NULL, v TEXT, w TEXT, updatedAt TEXT NOT NULL)`,
        `INSERT INTO t_new (id, v, updatedAt) SELECT id, v, updatedAt FROM t`
      )
      db.prepare(`DELETE FROM t WHERE id = '2'`).run()
    })
    a = result.a

    expect(read(pathA, `SELECT id FROM t ORDER BY id`)).toEqual([{ id: '1' }])
    await a.close()
  })

  it('作り直しで UNIQUE を足し、重複の片方を消すと、消した側だけが削除される', async () => {
    createBoth(`CREATE TABLE t ${T_COLUMNS}`)
    let a = open(pathA, 'a')
    let b = open(pathB, 'b')
    write(pathA, (db) => {
      db.prepare(`INSERT INTO t VALUES ('a1', 'x', ?)`).run(now())
      db.prepare(`INSERT INTO t VALUES ('a2', 'x', ?)`).run(now())
    })
    await syncRounds(a, b)
    // b は先に同じ移行を行う。b の作り直しの間には書き込まない
    await b.close()
    write(pathB, (db) => {
      db.pragma('foreign_keys = OFF')
      rebuildT(
        db,
        `(id TEXT PRIMARY KEY NOT NULL, v TEXT UNIQUE, updatedAt TEXT NOT NULL)`,
        `INSERT INTO t_new SELECT * FROM t WHERE id = 'a2'`
      )
    })
    b = open(pathB, 'b')

    const result = await recreateOnA(a, b, (db) => {
      rebuildT(
        db,
        `(id TEXT PRIMARY KEY NOT NULL, v TEXT UNIQUE, updatedAt TEXT NOT NULL)`,
        `INSERT INTO t_new SELECT * FROM t WHERE id = 'a2'`
      )
    })
    a = result.a

    expect(read(pathA, `SELECT id FROM t ORDER BY id`)).toEqual([{ id: 'a2' }])
    expect(read(pathB, `SELECT id FROM t ORDER BY id`)).toEqual([{ id: 'a2' }])
    const tombstones = read(
      pathA,
      `SELECT recordId FROM _tombstone WHERE tableName = 't' ORDER BY recordId`
    )
    expect(tombstones).toEqual([{ recordId: 'a1' }])
    await a.close()
    await b.close()
  })

  describe('ライブラリが入れた行の形は、変更として記録しない', () => {
    it('統合で隠れた行がある表を作り直しても、何も記録しない', async () => {
      const ddl = `(id TEXT PRIMARY KEY NOT NULL, v TEXT UNIQUE, updatedAt TEXT NOT NULL)`
      createBoth(`CREATE TABLE t ${ddl}`)
      let a = open(pathA, 'a')
      const b = open(pathB, 'b')
      write(pathA, (db) =>
        db.prepare(`INSERT INTO t VALUES ('a1', 'x', ?)`).run(now())
      )
      write(pathB, (db) =>
        db.prepare(`INSERT INTO t VALUES ('b1', 'x', ?)`).run(now())
      )
      await syncRounds(a, b)
      const versionsBefore = read(
        pathA,
        `SELECT * FROM _sns_rows_t ORDER BY id`
      )

      const result = await recreateOnA(a, b, (db) =>
        rebuildT(db, ddl, `INSERT INTO t_new SELECT * FROM t`)
      )
      a = result.a

      expect(read(pathA, `SELECT * FROM _sns_rows_t ORDER BY id`)).toEqual(
        versionsBefore
      )
      expect(read(pathA, `SELECT * FROM _tombstone`)).toEqual([])
      await a.close()
      await b.close()
    })

    it('統合された行を作り直しの間に消すと、統合されていた両方の主キーが削除される（原則3）', async () => {
      const ddl = `(id TEXT PRIMARY KEY NOT NULL, v TEXT UNIQUE, updatedAt TEXT NOT NULL)`
      createBoth(`CREATE TABLE t ${ddl}`)
      let a = open(pathA, 'a')
      const b = open(pathB, 'b')
      write(pathA, (db) =>
        db.prepare(`INSERT INTO t VALUES ('a1', 'x', ?)`).run(now())
      )
      write(pathB, (db) =>
        db.prepare(`INSERT INTO t VALUES ('b1', 'x', ?)`).run(now())
      )
      await syncRounds(a, b)

      const result = await recreateOnA(a, b, (db) => {
        rebuildT(db, ddl, `INSERT INTO t_new SELECT * FROM t`)
        db.prepare(`DELETE FROM t`).run()
      })
      a = result.a

      expect(read(pathA, `SELECT id FROM t`)).toEqual([])
      expect(read(pathB, `SELECT id FROM t`)).toEqual([])
      expect(
        read(
          pathA,
          `SELECT recordId FROM _tombstone WHERE tableName = 't' ORDER BY recordId`
        )
      ).toEqual([{ recordId: 'a1' }, { recordId: 'b1' }])
      await a.close()
      await b.close()
    })

    for (const action of ['CASCADE', 'SET NULL'] as const) {
      it(`親行が削除されている ON DELETE ${action} の子行がある表を作り直しても、何も記録しない`, async () => {
        const childDdl = `(id TEXT PRIMARY KEY NOT NULL, pid TEXT REFERENCES p(id) ON DELETE ${action}, updatedAt TEXT NOT NULL)`
        createBoth(
          `CREATE TABLE p (id TEXT PRIMARY KEY NOT NULL, updatedAt TEXT NOT NULL);
           CREATE TABLE c ${childDdl}`
        )
        let a = open(pathA, 'a')
        const b = open(pathB, 'b')
        write(pathA, (db) =>
          db.prepare(`INSERT INTO p VALUES ('p1', ?)`).run(now())
        )
        await syncRounds(a, b)
        write(pathB, (db) => db.prepare(`DELETE FROM p WHERE id = 'p1'`).run())
        write(pathA, (db) =>
          db.prepare(`INSERT INTO c VALUES ('c1', 'p1', ?)`).run(now())
        )
        await syncRounds(a, b)
        const versionsBefore = read(pathA, `SELECT * FROM _sns_rows_c`)
        const tombstonesBefore = read(
          pathA,
          `SELECT * FROM _tombstone ORDER BY tableName, recordId`
        )

        const result = await recreateOnA(a, b, (db) => {
          db.exec(`CREATE TABLE c_new ${childDdl}`)
          db.exec(`INSERT INTO c_new SELECT * FROM c`)
          db.exec(`DROP TABLE c`)
          db.exec(`ALTER TABLE c_new RENAME TO c`)
        })
        a = result.a

        expect(read(pathA, `SELECT * FROM _sns_rows_c`)).toEqual(versionsBefore)
        expect(
          read(pathA, `SELECT * FROM _tombstone ORDER BY tableName, recordId`)
        ).toEqual(tombstonesBefore)
        // 親行を書き直せば、子行は元の形で戻る（付則3）
        write(pathB, (db) =>
          db.prepare(`INSERT INTO p VALUES ('p1', ?)`).run(now())
        )
        await syncRounds(a, b)
        expect(read(pathB, `SELECT id, pid FROM c`)).toEqual([
          { id: 'c1', pid: 'p1' },
        ])
        await a.close()
        await b.close()
      })
    }

    it('統合された親行へ読み替えた外部キーを、子行の別の列の変更で書き換えない', async () => {
      const childDdl = `(id TEXT PRIMARY KEY NOT NULL, pid TEXT REFERENCES p(id) ON DELETE CASCADE, memo TEXT, updatedAt TEXT NOT NULL)`
      createBoth(
        `CREATE TABLE p (id TEXT PRIMARY KEY NOT NULL, name TEXT UNIQUE, updatedAt TEXT NOT NULL);
         CREATE TABLE c ${childDdl}`
      )
      let a = open(pathA, 'a')
      const b = open(pathB, 'b')
      write(pathA, (db) => {
        db.prepare(`INSERT INTO p VALUES ('pa', 'x', ?)`).run(now())
        db.prepare(`INSERT INTO c VALUES ('c1', 'pa', 'm0', ?)`).run(now())
      })
      write(pathB, (db) =>
        db.prepare(`INSERT INTO p VALUES ('pb', 'x', ?)`).run(now())
      )
      await syncRounds(a, b)
      write(pathA, (db) =>
        db
          .prepare(`UPDATE c SET memo = 'm1', updatedAt = ? WHERE id = 'c1'`)
          .run(now())
      )
      await syncRounds(a, b)

      const result = await recreateOnA(a, b, (db) => {
        db.exec(`CREATE TABLE c_new ${childDdl}`)
        db.exec(`INSERT INTO c_new SELECT * FROM c`)
        db.exec(`DROP TABLE c`)
        db.exec(`ALTER TABLE c_new RENAME TO c`)
      })
      a = result.a

      // 版は真の親 pa を指したまま
      expect(read(pathA, `SELECT id, pid, memo FROM _sns_rows_c`)).toEqual([
        { id: 'c1', pid: 'pa', memo: 'm1' },
      ])
      await a.close()
      await b.close()
    })
  })

  it('反映していない取り込みのある表では記録せず、警告する（付則5 の最後の段落）', async () => {
    createBoth(`CREATE TABLE t ${T_COLUMNS}`)
    let a = open(pathA, 'a')
    const b = open(pathB, 'b')
    write(pathA, (db) => {
      db.prepare(`INSERT INTO t VALUES ('1', 'x', ?)`).run(now())
      db.prepare(`INSERT INTO t VALUES ('2', 'y', ?)`).run(now())
    })
    await syncRounds(a, b)
    write(pathB, (db) =>
      db
        .prepare(`UPDATE t SET v = 'remote', updatedAt = ? WHERE id = '1'`)
        .run(now())
    )
    await b.syncNow()
    await a.close()

    // a が b の変更を取り込んだが、反映する前にプロセスが終わった状態を作る。
    // 取り込みが書くのは `_sns_rows_t`、`_sns_dirty`、`_sns_pending` で、ユーザーテーブルは古いまま
    const remote = read(pathB, `SELECT * FROM _sns_rows_t WHERE id = '1'`)[0]
    write(pathA, (db) => {
      db.prepare(
        `UPDATE _sns_rows_t SET v = ?, updatedAt = ?, _sns_ts = ?, _sns_lamport = ?, _sns_instance = ? WHERE id = '1'`
      ).run(
        remote.v,
        remote.updatedAt,
        remote._sns_ts,
        remote._sns_lamport,
        remote._sns_instance
      )
      for (const name of ['_sns_dirty', '_sns_pending']) {
        db.prepare(
          `INSERT INTO ${name} (tableName) VALUES ('t') ON CONFLICT DO NOTHING`
        ).run()
      }
    })

    const result = await recreateOnA(a, b, (db) => {
      rebuildT(db, T_COLUMNS, `INSERT INTO t_new SELECT * FROM t`)
      db.prepare(`DELETE FROM t WHERE id = '2'`).run()
    })
    a = result.a

    // 取り込んだ b の変更は戻さない。作り直しの間の削除は記録されない
    const expected = [
      { id: '1', v: 'remote' },
      { id: '2', v: 'y' },
    ]
    expect(read(pathA, `SELECT id, v FROM t ORDER BY id`)).toEqual(expected)
    expect(read(pathB, `SELECT id, v FROM t ORDER BY id`)).toEqual(expected)
    expect(result.first.warnings.length).toBeGreaterThan(0)
    await a.close()
    await b.close()
  })

  it('取り込みが _sns_pending に載せ、反映が消して、反映に使ったスキーマの文を _sns_schema に残す', async () => {
    createBoth(`CREATE TABLE t ${T_COLUMNS}`)
    const a = open(pathA, 'a')
    const b = open(pathB, 'b')
    write(pathB, (db) =>
      db.prepare(`INSERT INTO t VALUES ('1', 'x', ?)`).run(now())
    )
    await b.syncNow()
    await a.syncNow()

    expect(read(pathA, `SELECT tableName FROM _sns_pending`)).toEqual([])
    const schema = read(
      pathA,
      `SELECT tableName, ddl, indexes FROM _sns_schema`
    )
    expect(schema).toEqual([
      {
        tableName: 't',
        ddl: `CREATE TABLE t ${T_COLUMNS}`,
        indexes: '[]',
      },
    ])
    expect(read(pathA, `SELECT id, v FROM t`)).toEqual([{ id: '1', v: 'x' }])
    await a.close()
    await b.close()
  })

  it('列を足して作り直しても、統合された親行へ読み替えた外部キーを版に固めない', async () => {
    const childDdl = (extra: string) =>
      `(id TEXT PRIMARY KEY NOT NULL, pid TEXT REFERENCES p(id) ON DELETE CASCADE, memo TEXT,${extra} updatedAt TEXT NOT NULL)`
    createBoth(
      `CREATE TABLE p (id TEXT PRIMARY KEY NOT NULL, name TEXT UNIQUE, updatedAt TEXT NOT NULL);
       CREATE TABLE c ${childDdl('')}`
    )
    let a = open(pathA, 'a')
    let b = open(pathB, 'b')
    write(pathA, (db) => {
      db.prepare(`INSERT INTO p VALUES ('pa', 'x', ?)`).run(now())
      db.prepare(`INSERT INTO c VALUES ('c1', 'pa', 'm0', ?)`).run(now())
    })
    write(pathB, (db) =>
      db.prepare(`INSERT INTO p VALUES ('pb', 'x', ?)`).run(now())
    )
    await syncRounds(a, b)
    expect(read(pathA, `SELECT id, pid FROM c`)).toEqual([
      { id: 'c1', pid: 'pb' },
    ])
    const recreate = (db: Database.Database): void => {
      db.exec(`CREATE TABLE c_new ${childDdl(' extra TEXT,')}`)
      db.exec(
        `INSERT INTO c_new (id, pid, memo, updatedAt) SELECT id, pid, memo, updatedAt FROM c`
      )
      db.exec(`DROP TABLE c`)
      db.exec(`ALTER TABLE c_new RENAME TO c`)
    }
    await b.close()
    write(pathB, (db) => {
      db.pragma('foreign_keys = OFF')
      recreate(db)
    })
    b = open(pathB, 'b')

    const result = await recreateOnA(a, b, recreate)
    a = result.a

    // 版は真の親 pa を指したまま。pb を消せば、統合が解けて pa の子に戻れる
    expect(read(pathA, `SELECT id, pid FROM _sns_rows_c`)).toEqual([
      { id: 'c1', pid: 'pa' },
    ])
    await a.close()
    await b.close()
  })

  it('祖先の表に反映していない取り込みがあれば、子の表でも記録しない', async () => {
    const childDdl = `(id TEXT PRIMARY KEY NOT NULL, pid TEXT REFERENCES p(id) ON DELETE CASCADE, updatedAt TEXT NOT NULL)`
    createBoth(
      `CREATE TABLE p (id TEXT PRIMARY KEY NOT NULL, updatedAt TEXT NOT NULL);
       CREATE TABLE c ${childDdl}`
    )
    let a = open(pathA, 'a')
    const b = open(pathB, 'b')
    write(pathA, (db) => {
      db.prepare(`INSERT INTO p VALUES ('p1', ?)`).run(now())
      db.prepare(`INSERT INTO c VALUES ('c1', 'p1', ?)`).run(now())
      db.prepare(`INSERT INTO c VALUES ('c2', 'p1', ?)`).run(now())
    })
    await syncRounds(a, b)
    await a.close()
    write(pathA, (db) =>
      db
        .prepare(
          `INSERT INTO _sns_pending (tableName) VALUES ('p') ON CONFLICT DO NOTHING`
        )
        .run()
    )

    const result = await recreateOnA(a, b, (db) => {
      db.exec(`CREATE TABLE c_new ${childDdl}`)
      db.exec(`INSERT INTO c_new SELECT * FROM c`)
      db.exec(`DROP TABLE c`)
      db.exec(`ALTER TABLE c_new RENAME TO c`)
      db.prepare(`DELETE FROM c WHERE id = 'c2'`).run()
    })
    a = result.a

    expect(read(pathA, `SELECT id FROM c ORDER BY id`)).toEqual([
      { id: 'c1' },
      { id: 'c2' },
    ])
    expect(
      result.first.warnings.some(
        (warning) =>
          warning.code === 'unrecordedChangesSkipped' &&
          (warning.detail?.pendingTables as string[]).includes('p')
      )
    ).toBe(true)
    await a.close()
    await b.close()
  })

  it('_sns_pending の無い前の版の DB では、_sns_dirty を反映していない取り込みとして見る', async () => {
    createBoth(`CREATE TABLE t ${T_COLUMNS}`)
    let a = open(pathA, 'a')
    const b = open(pathB, 'b')
    write(pathA, (db) => {
      db.prepare(`INSERT INTO t VALUES ('1', 'x', ?)`).run(now())
    })
    await syncRounds(a, b)
    write(pathB, (db) => {
      db.prepare(`INSERT INTO t VALUES ('2', 'remote', ?)`).run(now())
    })
    await b.syncNow()
    await a.close()

    // a が b の行を取り込んだが、反映する前にプロセスが終わった、0.22 の DB を作る。
    // 0.22 には `_sns_pending` も `_sns_schema` も無く、取り込みは `_sns_dirty` に載る
    const remote = read(pathB, `SELECT * FROM _sns_rows_t WHERE id = '2'`)[0]
    write(pathA, (db) => {
      const columns = Object.keys(remote)
      db.prepare(
        `INSERT INTO _sns_rows_t (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
      ).run(...Object.values(remote))
      db.prepare(
        `INSERT INTO _sns_dirty (tableName) VALUES ('t') ON CONFLICT DO NOTHING`
      ).run()
      db.exec(`DROP TABLE _sns_pending`)
      db.exec(`DROP TABLE _sns_schema`)
    })

    const result = await recreateOnA(a, b, (db) => {
      rebuildT(db, T_COLUMNS, `INSERT INTO t_new SELECT * FROM t`)
    })
    a = result.a

    // ユーザーテーブルに無い取り込んだ行を、作り直しの間に消した行として記録しない
    const expected = [
      { id: '1', v: 'x' },
      { id: '2', v: 'remote' },
    ]
    expect(read(pathA, `SELECT id, v FROM t ORDER BY id`)).toEqual(expected)
    expect(read(pathB, `SELECT id, v FROM t ORDER BY id`)).toEqual(expected)
    expect(result.first.warnings.map((warning) => warning.code)).toContain(
      'unrecordedChangesSkipped'
    )
    await a.close()
    await b.close()
  })

  it('閉じている間に UNIQUE インデックスを足し、それで REPLACE が消した行も削除として記録する', async () => {
    const ddl = `CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL, email TEXT, updatedAt TEXT NOT NULL)`
    createBoth(ddl)
    let a = open(pathA, 'a')
    const b = open(pathB, 'b')
    write(pathA, (db) => {
      db.prepare(`INSERT INTO t VALUES ('a', 'x', ?)`).run(now())
    })
    await syncRounds(a, b)
    await a.close()

    // トリガーは残っているが、衝突を探すのは作ったときの一意のインデックスだけである。
    // `recursive_triggers` を有効にしない接続で書くので、REPLACE の削除では削除のトリガーが動かない
    const plain = new Database(pathA)
    try {
      plain.exec(`CREATE UNIQUE INDEX t_email ON t(email)`)
      plain.prepare(`INSERT OR REPLACE INTO t VALUES ('b', 'x', ?)`).run(now())
    } finally {
      plain.close()
    }
    write(pathB, (db) => db.exec(`CREATE UNIQUE INDEX t_email ON t(email)`))
    a = open(pathA, 'a')
    const first = await a.syncNow()
    await syncRounds(a, b)

    expect(first.warnings.map((warning) => warning.code)).toEqual([
      'unrecordedChangesRecorded',
    ])
    expect(read(pathA, `SELECT recordId FROM _tombstone`)).toEqual([
      { recordId: 'a' },
    ])
    // 削除が届いていれば、b の email を変えても a は戻らない
    write(pathB, (db) => {
      db.prepare(`UPDATE t SET email = 'y', updatedAt = ? WHERE id = 'b'`).run(
        now()
      )
    })
    await syncRounds(a, b)
    const expected = [{ id: 'b', email: 'y' }]
    expect(read(pathA, `SELECT id, email FROM t ORDER BY id`)).toEqual(expected)
    expect(read(pathB, `SELECT id, email FROM t ORDER BY id`)).toEqual(expected)
    await a.close()
    await b.close()
  })
})
