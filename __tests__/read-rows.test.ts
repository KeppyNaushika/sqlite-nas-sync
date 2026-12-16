import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import Database from 'better-sqlite3'
import { readRows, setupSync, SyncInstance } from '../src/index'

/**
 * 他のクライアントの行を読む（issue #46）。
 */
describe('readRows', () => {
  let testDir: string
  let nasDir: string
  const opened: SyncInstance[] = []

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sns-read-rows-'))
    nasDir = path.join(testDir, 'nas')
  })

  afterEach(async () => {
    for (const instance of opened.splice(0)) await instance.close()
    fs.rmSync(testDir, { recursive: true, force: true })
  })

  const write = (dbPath: string, sql: string): void => {
    const db = new Database(dbPath)
    try {
      db.exec(sql)
    } finally {
      db.close()
    }
  }

  const client = (clientId: string) => {
    const dbPath = path.join(testDir, `${clientId}.sqlite`)
    write(
      dbPath,
      `CREATE TABLE notes (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        ref TEXT,
        updatedAt TEXT NOT NULL
      )`
    )
    const instance = setupSync({
      dbPath,
      nasPath: nasDir,
      clientId,
      intervalMs: 3_600_000,
    })
    opened.push(instance)
    return { dbPath, instance }
  }

  /** a が2行書いて同期し、b がそれを取り込んで1行を直し、1行を消して同期する。a は b の変更を知らない */
  const scenario = async () => {
    const a = client('a')
    const b = client('b')
    write(
      a.dbPath,
      `INSERT INTO notes VALUES ('n1', 'いち', 'f1', '2026-01-01T00:00:00.000Z');
       INSERT INTO notes VALUES ('n2', 'に', 'f2', '2026-01-01T00:00:00.000Z')`
    )
    await a.instance.syncNow()
    await b.instance.syncNow()
    write(
      b.dbPath,
      `UPDATE notes SET title = 'いち改', ref = 'f3', updatedAt = '2026-01-02T00:00:00.000Z' WHERE id = 'n1';
       DELETE FROM notes WHERE id = 'n2'`
    )
    await b.instance.syncNow()
    return { a, b }
  }

  it('コピーごとの版と、併合して勝つ版を返す', async () => {
    await scenario()
    const result = await readRows({
      nasPath: nasDir,
      table: 'notes',
      columns: ['id', 'ref'],
    })

    expect(
      result.sources.map((source) => [source.clientId, source.ok]).sort()
    ).toEqual([
      ['a', true],
      ['b', true],
    ])
    const fromA = result.rows
      .filter((row) => row.source.endsWith('client-a.sqlite'))
      .map((row) => [row.id, row.deleted, row.values.ref])
      .sort()
    expect(fromA).toEqual([
      ['n1', false, 'f1'],
      ['n2', false, 'f2'],
    ])
    const fromB = result.rows
      .filter((row) => row.source.endsWith('client-b.sqlite'))
      .map((row) => [row.id, row.deleted, row.values.ref ?? null])
      .sort()
    expect(fromB).toEqual([
      ['n1', false, 'f3'],
      ['n2', true, null],
    ])
    expect(result.latest).toEqual([
      { id: 'n1', values: { id: 'n1', ref: 'f3' }, deleted: false },
      { id: 'n2', values: {}, deleted: true },
    ])
  })

  it('手元の DB の、まだ NAS に置いていない行も読める', async () => {
    const { a } = await scenario()
    write(
      a.dbPath,
      `INSERT INTO notes VALUES ('n9', 'まだ置いていない', 'f9', '2026-01-03T00:00:00.000Z')`
    )
    const result = await readRows({
      nasPath: nasDir,
      localDbPaths: [a.dbPath],
      table: 'notes',
      columns: ['ref'],
    })
    const local = result.sources.find((source) => source.path === a.dbPath)
    expect(local).toEqual({ path: a.dbPath, clientId: null, ok: true })
    expect(result.latest.map((row) => [row.id, row.deleted])).toEqual([
      ['n1', false],
      ['n2', true],
      ['n9', false],
    ])
  })

  it('表や列が無いソース、読めないコピーは ok: false と理由で返す', async () => {
    await scenario()
    fs.writeFileSync(path.join(nasDir, 'client-broken.sqlite'), 'not a db')

    const missingTable = await readRows({ nasPath: nasDir, table: 'nothing' })
    expect(missingTable.rows).toEqual([])
    for (const source of missingTable.sources) {
      expect(source.ok).toBe(false)
      expect(source.error).toBeTruthy()
    }

    const missingColumn = await readRows({
      nasPath: nasDir,
      table: 'notes',
      columns: ['nope'],
    })
    expect(missingColumn.sources.every((source) => !source.ok)).toBe(true)
    expect(
      missingColumn.sources.find((source) => source.clientId === 'a')?.error
    ).toMatch(/nope/)

    const normal = await readRows({ nasPath: nasDir, table: 'notes' })
    expect(
      normal.sources.find((source) => source.clientId === 'broken')?.ok
    ).toBe(false)
    expect(normal.latest).toHaveLength(2)
  })

  it('手元の DB が無ければ ok: false で返す', async () => {
    await scenario()
    const missing = path.join(testDir, 'missing.sqlite')
    const result = await readRows({
      nasPath: nasDir,
      localDbPaths: [missing],
      table: 'notes',
    })
    expect(result.sources.find((source) => source.path === missing)?.ok).toBe(
      false
    )
    expect(fs.existsSync(missing)).toBe(false)
  })

  it('nasPath のフォルダが無ければ例外にする', async () => {
    // 空の結果を返すと、手元の DB だけが ok になり、他のクライアントの行が無いように見える
    const { dbPath } = client('a')
    await expect(
      readRows({
        nasPath: path.join(testDir, 'unmounted'),
        localDbPaths: [dbPath],
        table: 'notes',
      })
    ).rejects.toThrow('nasPath')
  })
})
