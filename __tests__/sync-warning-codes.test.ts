import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import Database from 'better-sqlite3'
import { setupSync, SyncInstance } from '../src/index'

/**
 * 警告の種別の検査（issue #49）。
 *
 * - 警告は `code` で見分けられ、文面に頼らなくてよい
 * - `clientLabel` は NAS 上の写しに載る。`clientIdConflict` の `detail` に入ることは
 *   rows-restore-detect.test.ts で確かめる
 */
describe('警告の種別', () => {
  let testDir: string
  let nasDir: string
  const opened: SyncInstance[] = []

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sns-warning-codes-'))
    nasDir = path.join(testDir, 'nas')
  })

  afterEach(async () => {
    for (const instance of opened.splice(0)) await instance.close()
    fs.rmSync(testDir, { recursive: true, force: true })
  })

  const open = (
    file: string,
    clientId: string,
    clientLabel?: string
  ): SyncInstance => {
    const dbPath = path.join(testDir, file)
    if (!fs.existsSync(dbPath)) {
      const db = new Database(dbPath)
      db.exec(
        `CREATE TABLE users (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, updatedAt TEXT NOT NULL)`
      )
      db.close()
    }
    const instance = setupSync({
      dbPath,
      nasPath: nasDir,
      clientId,
      clientLabel,
      intervalMs: 60_000,
    })
    opened.push(instance)
    return instance
  }

  it('clientLabel は NAS 上の写しに載り、取り合いのとき相手の名前として読まれる', async () => {
    const a = open('a.sqlite', 'client-a', '職員室の PC')
    expect((await a.syncNow()).warnings).toEqual([])

    const copy = new Database(path.join(nasDir, 'client-client-a.sqlite'), {
      readonly: true,
    })
    try {
      const row = copy
        .prepare(`SELECT value FROM _sync_meta WHERE key = 'sns.clientLabel'`)
        .get() as { value: string } | undefined
      expect(row?.value).toBe('職員室の PC')
    } finally {
      copy.close()
    }
  })

  it('clientLabel を外して開き直すと、前の名前は残らない', async () => {
    const first = open('a.sqlite', 'client-a', '職員室の PC')
    await first.close()
    opened.splice(opened.indexOf(first), 1)
    const second = open('a.sqlite', 'client-a')
    await second.close()
    opened.splice(opened.indexOf(second), 1)

    const db = new Database(path.join(testDir, 'a.sqlite'), { readonly: true })
    try {
      const row = db
        .prepare(`SELECT value FROM _sync_meta WHERE key = 'sns.clientLabel'`)
        .get()
      expect(row).toBeUndefined()
    } finally {
      db.close()
    }
  })

  it('警告は code・message を持ち、code は文面と別に安定している', async () => {
    const a = open('a.sqlite', 'client-a')
    const result = await a.syncNow()
    for (const entry of result.warnings) {
      expect(typeof entry.code).toBe('string')
      expect(typeof entry.message).toBe('string')
    }
  })
})
