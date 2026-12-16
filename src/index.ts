/**
 * sqlite-nas-sync - NAS環境でのSQLite分散同期ライブラリ。
 *
 * 各クライアントのローカル DB を NAS 上の共有ディレクトリにコピーし、互いのコピーを読んで、ユーザーテーブルへの変更を LWW で統合する。
 * 同期の仕様は `docs/principles.md` にある。
 *
 * アプリケーションがユーザーテーブルに書き込むと、トリガーがそのバージョンを内部テーブル（`_sns_rows_<テーブル>` と `_tombstone`）に記録する。
 * 他のクライアントとやり取りするのはこの内部テーブルだけで、ユーザーテーブルは内部テーブルのバージョンから作り直す。
 * そのため、取り込みがユーザーテーブルの制約（`UNIQUE`・外部キー・`NOT NULL`）で失敗することはない。
 *
 * @remarks
 * 主なエントリポイントは {@link setupSync} 関数。
 * この関数に {@link SyncConfig} を渡すと、同期操作を行う
 * {@link SyncInstance} が返される。
 *
 * 同期対象テーブルはDBから自動検出されるため、明示的な指定は不要。
 * `id` カラムと `updatedAt` カラムを持つ非内部テーブルが対象となる。
 *
 * @example
 * ```ts
 * import { setupSync } from 'sqlite-nas-sync';
 *
 * const sync = setupSync({
 *   dbPath: './data/local.sqlite',
 *   nasPath: '/mnt/nas/shared-db/',
 *   clientId: 'client-abc123',
 * });
 *
 * // 手動同期
 * const result = await sync.syncNow();
 * console.log(`${result.inserted} inserted, ${result.updated} updated`);
 *
 * // 定期同期（30秒間隔）
 * sync.start();
 *
 * // 停止
 * sync.stop();
 * ```
 *
 * @packageDocumentation
 */
import Database from 'better-sqlite3'
import {
  ConsolidateConfig,
  ConsolidateResult,
  SyncConfig,
  SyncInstance,
  SyncResult,
  SyncStatus,
  SyncEvent,
  SyncEventCallback,
  SyncWarning,
  SyncWarningCode,
  DEFAULTS,
} from './types'
import { discoverTables, validateDatabase } from './validator'
import { computeSchemaHash, readSchemaVersion } from './setup/schema-version'
import { setupRowsLedgers } from './setup/rows-ledgers'
import { checkRowsPreconditions } from './setup/rows-preflight'
import { migrateToRows } from './rows/migrate'
import { SNS_META_KEYS, newInstanceId, writeSnsMeta } from './rows/meta'
import { clearRebuildingFlag } from './rows/restore-detect'
import { createRebuildState } from './rows/rebuild'
import { RowsSyncRuntime, performSync } from './sync'
import { createIdleMemory } from './sync/idle'
import { createSyncWorker } from './worker-host'
import { warning } from './warnings'
import { removeSyncFrom } from './teardown'

/** {@link prepareDatabase} の結果。 */
interface PreparedDatabase {
  tables: ReturnType<typeof discoverTables>
  /** 最初の同期の `warnings` に載せる警告 */
  setupWarnings: SyncWarning[]
  instanceId: string
  resolvedConfig: SyncConfig
}

/**
 * {@link setupSync} の準備のうち、例外を投げうる部分（表の検出・前提の確認・移行・仕掛けの取り付け）。
 *
 * 例外を投げたら、呼ぶ側が接続を閉じる。
 */
function prepareDatabase(
  db: Database.Database,
  config: SyncConfig,
  primaryKey: string
): PreparedDatabase {
  db.pragma('journal_mode = WAL')

  // 同期対象テーブルを自動検出
  const tables = discoverTables(db, {
    primaryKey,
    excludeTables: config.excludeTables,
    tableOptions: config.tableOptions,
    onWarning: config.onDiscoveryWarning,
  })

  if (tables.length === 0) {
    throw new Error(
      `No sync tables discovered in ${config.dbPath}. ` +
        `Ensure tables exist with "${primaryKey}" and "updatedAt" columns ` +
        `(or pass tableOptions to use a different timestamp column).`
    )
  }

  // 検出結果の通知（「想定とのズレ」の早期発見用）。**受け口が無ければ何も出さない。**
  // ライブラリが利用者に断りなく標準出力へ書くと、利用側のログが表名で埋まる
  config.onTablesDiscovered?.(tables.map((t) => t.name))

  // バリデーション（discoverTablesは存在チェック済みだが、PK型まではチェックしない）
  const errors = validateDatabase(db, tables, primaryKey)
  if (errors.length > 0) {
    throw new Error(
      `Validation failed:\n${errors.map((e) => `  ${e.table}: ${e.message}`).join('\n')}`
    )
  }

  // アプリ側のスキーマ版。明示指定がなければテーブルスキーマから自動生成する。
  // `_sync_meta` へ書かれるのは `<アプリの版>;sns-format=rows1`（§3.8）で、
  // 相手の見送りの判定はこの**文字列ぜんたい**の一致で行う（§4.2）
  const appSchemaVersion = config.schemaVersion ?? computeSchemaHash(db, tables)

  // 前提の確認（§1.8）。破れていれば例外、気がかりは警告として返る
  const preflight = checkRowsPreconditions(
    db,
    tables.map((t) => ({ name: t.name, timestampColumn: t.timestampColumn }))
  )
  const setupWarnings = [...preflight.warnings]

  // 旗の残りは**トリガーを作る前に**消す（§3.10 の I）。残っている間、
  // アプリの書き込みは1つも事実にならないのに、警告も例外も出ない
  if (clearRebuildingFlag(db)) {
    setupWarnings.push(
      warning(
        'rebuildFlagLeft',
        '_sns_rebuilding に行が残っていたので消した（前回の同期がユーザーテーブルへの反映の途中で止まった可能性がある）'
      )
    )
  }

  // 端末の id は毎回作り直す（§3.2）
  const instanceId = newInstanceId()
  const migration = migrateToRows(db, {
    tables: tables.map((t) => ({
      name: t.name,
      timestampColumn: t.timestampColumn,
    })),
    instanceId,
    appSchemaVersion,
  })
  setupWarnings.push(...migration.warnings)

  // 表に触らない帳簿（`_sync_state` / `_changelog_prune` / `_sync_meta`）。
  // 移行が `_sync_state` を空にすることがあるので、そのあとで作る
  setupRowsLedgers(db)

  // 人が見分けるための名前を NAS 上のコピーに載せる（`clientIdConflict` の相手の名前になる）
  if (config.clientLabel === undefined) {
    db.prepare(`DELETE FROM _sync_meta WHERE key = ?`).run(
      SNS_META_KEYS.clientLabel
    )
  } else {
    writeSnsMeta(db, SNS_META_KEYS.clientLabel, config.clientLabel)
  }

  // `migrateToRows` が書いた `<アプリの版>;sns-format=rows1` をそのまま持ち回る
  const resolvedSchemaVersion = readSchemaVersion(db) ?? appSchemaVersion

  // configにresolved値を反映（performSyncで参照される）
  const resolvedConfig: SyncConfig = {
    ...config,
    schemaVersion: resolvedSchemaVersion,
  }

  return { tables, setupWarnings, instanceId, resolvedConfig }
}

/** `setTimeout` が待てる最長のミリ秒。これを超えると Node.js は 1 ミリ秒で呼ぶ */
const MAX_DELAY_MS = 2 ** 31 - 1

/** 間隔と待ちの長さを調べる。0 以上（`allowZero` でなければ正）で、{@link MAX_DELAY_MS} 以下の有限の数 */
function assertDelay(name: string, value: number, allowZero: boolean): void {
  if (
    !Number.isFinite(value) ||
    value < 0 ||
    (!allowZero && value === 0) ||
    value > MAX_DELAY_MS
  ) {
    throw new Error(
      `${name} must be a ${allowZero ? 'non-negative' : 'positive'} finite number of milliseconds up to ${MAX_DELAY_MS} (got ${String(value)})`
    )
  }
}

/**
 * 同期インスタンスを作成する。
 *
 * 次の順に準備して、{@link SyncInstance} を返す。
 *
 * 1. ローカル DB を開き、WAL モードにする
 * 2. {@link discoverTables} で同期するテーブルを検出する
 * 3. テーブルと DB が前提を満たすかを確かめる。満たさなければ例外を投げる。気になる点は警告として最初の同期の `warnings` に載せる
 * 4. 同期に使う内部テーブルとトリガーを作る。以前のバージョンのライブラリの形式の DB は移行し、テーブルの列の増減にも追従する
 *
 * 呼ぶたびにこのクライアントを識別する乱数を作り直す。
 * 同じ `clientId` を使う別のクライアントが NAS 上のコピーを書き換えていないかを、これで見分ける。
 *
 * @param config - 同期設定
 * @returns 同期操作を行うインスタンス
 * @throws 次のいずれかに当たる場合。
 * - 同期するテーブルが1つも見つからない
 * - 同期するテーブルが次のどれかに当たる（`Validation failed` またはそれぞれの文面）
 *   - `primaryKey` の列が無い、`TEXT` でない、テーブルで宣言された主キーでない
 *   - 主キーが無い、複合主キーである、`NOT NULL` でも `WITHOUT ROWID` でもない、主キーが NULL の行がある
 *   - 時刻列に ISO-8601 の文字列でない値がある行がある
 *   - `CHECK` 制約・部分索引の条件・式索引の式に、決定的でない関数・独自に登録した関数・組み込みでない照合順序がある、または索引の定義を読めない
 *   - 列名が `_sns_` で始まる
 * - 同期するテーブルを親とする外部キーが、親の主キー以外の列を参照している（子が同期しないテーブルでも同じ）
 * - テーブルに増えた列が `NOT NULL` で既定値が定数でなく、ユーザーテーブルから埋め直せない行がある
 *
 * 例外を投げるときは、開いた DB の接続を閉じてから投げる。
 *
 * @example
 * ```ts
 * const sync = setupSync({
 *   dbPath: './data/local.sqlite',
 *   nasPath: '/mnt/nas/shared-db/',
 *   clientId: 'client-abc123',
 *   intervalMs: 60000,         // 1分間隔
 *   changelogRetentionDays: 14 // 14日間保持
 * });
 * ```
 */
export function setupSync(config: SyncConfig): SyncInstance {
  const primaryKey = config.primaryKey ?? DEFAULTS.primaryKey
  if (config.intervalMs !== undefined) {
    assertDelay('intervalMs', config.intervalMs, false)
  }

  // ローカルDB接続
  const db = new Database(config.dbPath)
  let prepared: PreparedDatabase
  try {
    prepared = prepareDatabase(db, config, primaryKey)
  } catch (error) {
    // 開いた接続を閉じてから投げる。閉じないと、Windows ではアプリがこの DB ファイルを
    // 消すことも置き換えることもできない（接続は GC されるまで残る）
    db.close()
    throw error
  }
  const { tables, setupWarnings, instanceId, resolvedConfig } = prepared

  // 作り直しの記憶は `SyncInstance` が全体で1つ持つ（§3.7.4）。同期のたびに
  // 作り直すと、見送りがいくら続いても k 回目の合流経路へ入れない
  // 無駄な転送を落とすための覚えも、`SyncInstance` が1つ持つ（`src/sync/idle.ts`）。
  // **プロセスの中にしか無い**ので、立ち上げ直せば必ず1回は読み・上げる
  // ワーカーも1つ持ち、同期をまたいで使い回す（起動は最初に使うとき。`close` で止める）
  const runtime: RowsSyncRuntime = {
    rebuild: createRebuildState(),
    instanceId,
    idle: createIdleMemory(config.suppressIdleSync ?? true),
    worker: createSyncWorker(),
  }

  // 検出済みテーブル名のスナップショット
  const syncedTableNames = tables.map((t) => t.name)

  // 内部状態
  /** 定期同期の次の回を待っているタイマー。同期の実行中は無い */
  let timer: ReturnType<typeof setTimeout> | null = null
  /** `start()` で定期同期を始めてから、`stop()` するまで */
  let isRunning = false
  let intervalMs = resolvedConfig.intervalMs ?? DEFAULTS.intervalMs
  let isSyncing = false
  /** 実行中の同期。`close` と、待っている呼び出しが終わりを待つために持つ */
  let currentSync: Promise<SyncResult> | null = null
  /** 実行中の同期の終わりを待っている、次の1回 */
  let queuedSync: Promise<SyncResult> | null = null
  let isClosed = false
  let lastSyncedAt: Date | null = null
  let lastResult: SyncResult | null = null
  const listeners = new Map<SyncEvent, SyncEventCallback[]>()

  function emit(event: SyncEvent, data?: unknown): void {
    const cbs = listeners.get(event) ?? []
    for (const cb of cbs) {
      try {
        cb(data)
      } catch {
        // リスナーのエラーは飲み込む
      }
    }
  }

  /** 同期を1回実行する。呼ぶのは同期が実行中でないときだけ */
  async function runSync(): Promise<SyncResult> {
    isSyncing = true
    const running = (async (): Promise<SyncResult> => {
      // 下で `currentSync` に入れてから知らせる。受け手が `syncNow()` を呼ぶと、この回の終わりを待つ
      await Promise.resolve()
      emit('sync:start')
      try {
        const result = await performSync(db, resolvedConfig, tables, runtime)
        // `setupSync` で気づいたことは、最初の1回の結果に載せて持ち主へ渡す
        if (setupWarnings.length > 0) {
          result.warnings.unshift(...setupWarnings)
          setupWarnings.length = 0
        }
        lastResult = result
        lastSyncedAt = new Date()
        emit('sync:complete', result)
        return result
      } catch (error) {
        emit('sync:error', error)
        throw error
      } finally {
        isSyncing = false
        currentSync = null
      }
    })()
    currentSync = running
    return running
  }

  /** 定期同期の次の回を `delay` ミリ秒後に予約する */
  function schedule(delay: number): void {
    timer = setTimeout(() => {
      timer = null
      void instance
        .syncNow()
        .catch(() => {
          // エラーは sync:error イベントで通知済み
        })
        .finally(() => {
          // 前の回が終わってから次の待ちを始めるので、同期が間隔より長くかかっても重ならない
          if (isRunning && !isClosed && timer === null) schedule(intervalMs)
        })
    }, delay)
  }

  const instance: SyncInstance = {
    async syncNow(): Promise<SyncResult> {
      if (isClosed) {
        throw new Error('Sync instance is closed')
      }
      // 実行中の同期があれば、その終わりを待ってから1回だけ実行する。
      // 待っている間に呼ばれた分は、同じ1回の結果を受け取る
      if (queuedSync) return queuedSync
      if (!isSyncing) return runSync()
      const previous = currentSync
      const queued = (async (): Promise<SyncResult> => {
        try {
          await previous
        } catch {
          // 前の回の例外は、その呼び出し元へ返っている
        }
        queuedSync = null
        return runSync()
      })()
      queuedSync = queued
      return queued
    },

    start(options?: { initialDelayMs?: number }): void {
      if (isClosed) {
        throw new Error('Sync instance is closed')
      }
      if (isRunning) return
      const initialDelayMs = options?.initialDelayMs ?? intervalMs
      assertDelay('initialDelayMs', initialDelayMs, true)
      isRunning = true
      schedule(initialDelayMs)
    },

    setIntervalMs(ms: number): void {
      assertDelay('intervalMs', ms, false)
      intervalMs = ms
      // 次の回を待っている途中なら、新しい間隔で待ち直す
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
        schedule(ms)
      }
    },

    stop(): void {
      isRunning = false
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    },

    async close(): Promise<void> {
      if (isClosed) return
      isClosed = true
      instance.stop()
      // 実行中の同期と、その終わりを待っている次の1回が終わってから閉じる
      for (const pending of [currentSync, queuedSync]) {
        if (!pending) continue
        try {
          await pending
        } catch {
          // 同期の例外は syncNow の呼び出し元へ返っている。ここでは閉じることだけを行う
        }
      }
      await runtime.worker?.close()
      db.close()
    },

    getStatus(): SyncStatus {
      return {
        isSyncing,
        lastSyncedAt,
        lastResult,
        isRunning,
      }
    },

    getSyncedTables(): string[] {
      return [...syncedTableNames]
    },

    on(event: SyncEvent, callback: SyncEventCallback): void {
      const existing = listeners.get(event) ?? []
      existing.push(callback)
      listeners.set(event, existing)
    },
  }

  return instance
}

// 公開API: テーブル自動検出
export { discoverTables } from './validator'

/** {@link consolidate} の結果に1つでもあれば、同期の表を取り除かない警告 */
const INCOMPLETE_CODES: ReadonlySet<SyncWarningCode> = new Set<SyncWarningCode>(
  [
    'remoteUnreadable',
    'remoteSchemaMismatch',
    'remoteSkipped',
    'tableSkipped',
    'remoteSyncFailed',
    'rebuildDeferred',
    'rebuildFailed',
    'unplaceable',
  ]
)

/**
 * NAS 上の全部のコピーを、同期に参加しない1つの DB にまとめる。
 *
 * `dbPath` の DB に対して {@link setupSync} と同じ準備（前提の確認・移行・トリガーの取り付け）をし、
 * NAS 上の全部のコピーを読み位置によらず取り込んで、ユーザーテーブルへ反映する。
 * まとめ先の DB にあった行も、1つのクライアントの内容としてまとめる。
 *
 * - 自分のコピーを NAS に置かない。NAS には何も書かない
 * - 復元の検出と `clientId` の取り合いの確認は行わない
 * - スキーマのバージョンが違うコピーは取り込まず、`skippedRemotes` に返す
 * - `removeSyncTables` が真なら、最後に {@link removeSync} と同じものを取り除く
 *
 * まとめている間、他のクライアントは動いていてよい。結果は、その時点で読めたコピーの内容である。
 * まとめた DB を同期に参加させるときは、既存のどのクライアントとも違う `clientId` を使うこと。
 *
 * @throws {@link setupSync} と同じ場合と、`nasPath` のフォルダが無い場合
 */
export async function consolidate(
  config: ConsolidateConfig
): Promise<ConsolidateResult> {
  const { removeSyncTables = false, ...rest } = config
  // どのコピーの名前（`client-<id>.sqlite`）とも一致しない id。自分のコピーとして除くものが無い
  const syncConfig: SyncConfig = { ...rest, clientId: '' }
  const primaryKey = config.primaryKey ?? DEFAULTS.primaryKey
  const db = new Database(config.dbPath)
  try {
    const { tables, setupWarnings, instanceId, resolvedConfig } =
      prepareDatabase(db, syncConfig, primaryKey)
    const result = await performSync(db, resolvedConfig, tables, {
      rebuild: createRebuildState(),
      instanceId,
      consolidate: true,
    })
    result.warnings.unshift(...setupWarnings)
    // 読めなかったコピーや置けなかった行があれば、ユーザーテーブルはまだ全部を写していない。
    // ここで取り除くと、取り込めなかった版と内部テーブルにしか無い版を失う
    const complete =
      result.skippedRemotes.length === 0 &&
      !result.warnings.some((entry) => INCOMPLETE_CODES.has(entry.code))
    const removedSyncTables = removeSyncTables && complete
    if (removedSyncTables) removeSyncFrom(db)
    return { ...result, removedSyncTables }
  } finally {
    db.close()
  }
}

// 公開API: 他のクライアントの行を読む
export { readRows } from './read-rows'

// 公開API: 同期の仕組みを取り除く
export { REMOVE_SYNC_QUERY, removeSync } from './teardown'

// 公開型のre-export
export type {
  ReadRowsOptions,
  ReadRowsResult,
  ReadRowsSource,
  ReadRowsVersion,
  ReadRowsLatest,
  ConsolidateConfig,
  ConsolidateResult,
  TableConfig,
  TableOptions,
  DiscoverOptions,
  SyncConfig,
  SyncInstance,
  SyncResult,
  SyncWarning,
  SyncWarningCode,
  SyncTransfers,
  SkippedRemote,
  RecordFold,
  ParentDeletedRecord,
  SyncStatus,
  SyncEvent,
  SyncEventCallback,
} from './types'
