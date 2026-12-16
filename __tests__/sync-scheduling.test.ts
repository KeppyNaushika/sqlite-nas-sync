import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import Database from 'better-sqlite3'
import { setupSync, SyncInstance } from '../src/index'

/**
 * 同期の呼び方の検査（issue #44）。
 *
 * - `syncNow()` は、実行中の同期があればその終わりを待ってから1回実行する
 * - 定期同期は前の同期が終わってから次を待つので重ならない
 * - `start({ initialDelayMs })` で最初の同期までの待ちを、`setIntervalMs` で間隔を変えられる
 */
describe('同期の呼び方', () => {
  let testDir: string
  let dbPath: string
  let nasDir: string
  let sync: SyncInstance | null = null

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sns-scheduling-'))
    dbPath = path.join(testDir, 'local.sqlite')
    nasDir = path.join(testDir, 'nas')
    const db = new Database(dbPath)
    db.exec(
      `CREATE TABLE users (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, updatedAt TEXT NOT NULL)`
    )
    db.close()
  })

  afterEach(async () => {
    await sync?.close()
    sync = null
    fs.rmSync(testDir, { recursive: true, force: true })
  })

  const open = (intervalMs = 60_000): SyncInstance => {
    sync = setupSync({
      dbPath,
      nasPath: nasDir,
      clientId: 'client-a',
      intervalMs,
    })
    return sync
  }

  /** 同期の開始と終わりを数え、2つが重なったら記録する */
  const watch = (instance: SyncInstance) => {
    const seen = {
      starts: 0,
      completes: 0,
      errors: [] as unknown[],
      overlap: false,
    }
    let running = false
    instance.on('sync:start', () => {
      if (running) seen.overlap = true
      running = true
      seen.starts += 1
    })
    instance.on('sync:complete', () => {
      running = false
      seen.completes += 1
    })
    instance.on('sync:error', (error) => {
      running = false
      seen.errors.push(error)
    })
    return seen
  }

  const until = async (condition: () => boolean, timeoutMs = 10_000) => {
    const started = Date.now()
    while (!condition()) {
      if (Date.now() - started > timeoutMs) throw new Error('待ちきれなかった')
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }

  it('同期の実行中に呼んだ syncNow は、終わるのを待ってから1回だけ実行し、待った全員が同じ結果を受け取る', async () => {
    const instance = open()
    const seen = watch(instance)

    const first = instance.syncNow()
    const second = instance.syncNow()
    const third = instance.syncNow()
    const results = await Promise.all([first, second, third])

    expect(results[1]).toBe(results[2])
    expect(results[0]).not.toBe(results[1])
    expect(seen.starts).toBe(2)
    expect(seen.completes).toBe(2)
    expect(seen.errors).toEqual([])
    expect(seen.overlap).toBe(false)
  })

  it('close は、実行中の同期とその終わりを待っている1回が終わってから閉じる', async () => {
    const instance = open()
    const seen = watch(instance)

    const first = instance.syncNow()
    const second = instance.syncNow()
    await instance.close()

    await expect(first).resolves.toBeDefined()
    await expect(second).resolves.toBeDefined()
    expect(seen.completes).toBe(2)
    await expect(instance.syncNow()).rejects.toThrow('Sync instance is closed')
  })

  it('定期同期は、間隔が同期より短くても重ならず、例外にもならない', async () => {
    const instance = open(1)
    const seen = watch(instance)

    instance.start({ initialDelayMs: 0 })
    await until(() => seen.completes >= 5)
    instance.stop()

    expect(seen.overlap).toBe(false)
    expect(seen.errors).toEqual([])
  })

  it('initialDelayMs で最初の同期までの待ちを決められる', async () => {
    const instance = open(60_000)
    const seen = watch(instance)

    instance.start({ initialDelayMs: 0 })
    await until(() => seen.completes >= 1)

    expect(instance.getStatus().isRunning).toBe(true)
  })

  it('setIntervalMs は、次の同期を待っている途中なら新しい間隔で待ち直す', async () => {
    const instance = open(60_000)
    const seen = watch(instance)

    instance.start()
    instance.setIntervalMs(10)
    await until(() => seen.completes >= 2)

    expect(seen.overlap).toBe(false)
  })

  it('stop したあとは、待っていた同期も行わない', async () => {
    const instance = open(60_000)
    const seen = watch(instance)

    instance.start({ initialDelayMs: 20 })
    instance.stop()
    await new Promise((resolve) => setTimeout(resolve, 60))

    expect(seen.starts).toBe(0)
    expect(instance.getStatus().isRunning).toBe(false)
  })

  it('間隔と待ちの長さに使えない値を渡すと例外になる', () => {
    const instance = open()

    expect(() => instance.setIntervalMs(0)).toThrow('intervalMs')
    expect(() => instance.setIntervalMs(Number.NaN)).toThrow('intervalMs')
    expect(() => instance.setIntervalMs(-1)).toThrow('intervalMs')
    expect(() => instance.start({ initialDelayMs: -1 })).toThrow(
      'initialDelayMs'
    )
    expect(instance.getStatus().isRunning).toBe(false)
  })

  it('setTimeout が待てる長さ（2^31-1 ミリ秒）を超える値は例外になる', async () => {
    // 超えた値を Node.js は 1 ミリ秒として扱うので、同期が休みなく続く
    const tooLong = 2 ** 31
    expect(() => open(tooLong)).toThrow('intervalMs')
    sync = null

    const instance = open()
    expect(() => instance.setIntervalMs(tooLong)).toThrow('intervalMs')
    expect(() => instance.start({ initialDelayMs: tooLong })).toThrow(
      'initialDelayMs'
    )
    instance.setIntervalMs(2 ** 31 - 1)
    expect(instance.getStatus().isRunning).toBe(false)
  })

  it('sync:start の受け手が syncNow を呼んでも、同期は重ならない', async () => {
    const instance = open()
    const seen = watch(instance)
    const nested: Promise<unknown>[] = []
    instance.on('sync:start', () => {
      if (seen.starts === 1) nested.push(instance.syncNow())
    })

    await instance.syncNow()
    await Promise.all(nested)

    expect(seen.starts).toBe(2)
    expect(seen.completes).toBe(2)
    expect(seen.errors).toEqual([])
    expect(seen.overlap).toBe(false)
  })
})
