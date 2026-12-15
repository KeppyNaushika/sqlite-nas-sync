/**
 * `_sync_meta` の「案A の鍵」（設計書 `docs/rows-table-design.md` §3.1）。
 *
 * | 鍵 | 中身 |
 * | --- | --- |
 * | `sns.instanceId` | いまの `setupSync` の端末の id（`crypto.randomBytes(16)`） |
 * | `sns.generation` | `copyToNas` の前に +1 する値 |
 * | `sns.lastInstance` | 自分が最後に NAS の写しへ書いたときの `instanceId` |
 * | `sns.lastLamport` | 同じく、そのときの `lamport` |
 * | `sns.syncedTables` | 前回の移行で同期した表の名前（JSON の配列）。同期する表が増えたかを見る（`src/rows/migrate.ts`） |
 *
 * **鍵の名前は固定**（§3.1 の H）。`sns.lastInstance` と `sns.lastLamport` は §3.10 の「復元・巻き戻り」と
 * 「写しの取り合い」の判定に使うので、綴りが端末ごとに違うと検出が効かない。
 *
 * @module rows/meta
 * @internal
 */
import * as crypto from 'crypto'
import Database from 'better-sqlite3'

/** `_sync_meta` に置く案A の鍵（設計書 §3.1）。 */
export const SNS_META_KEYS = {
  instanceId: 'sns.instanceId',
  generation: 'sns.generation',
  lastInstance: 'sns.lastInstance',
  lastLamport: 'sns.lastLamport',
  syncedTables: 'sns.syncedTables',
  /**
   * 人が見分けるためのこのクライアントの名前（`SyncConfig.clientLabel`）。
   * NAS 上のコピーに載り、同じ `clientId` の衝突を知らせるときに相手の名前として読む
   */
  clientLabel: 'sns.clientLabel',
} as const

/** {@link SNS_META_KEYS} の値の型。 */
type SnsMetaKey = (typeof SNS_META_KEYS)[keyof typeof SNS_META_KEYS]

/**
 * 端末の id を1つ作る（設計書 §3.2）。
 *
 * `setupSync` のたびに作り直す。使い回すと、**復元された DB が
 * 同じ `instanceId` で同じ lamport を名乗り直す**ことになり、
 * 不変条件 U（`(t, k, iid, L, 種類)` が版を一意に定める）が破れる。
 */
export function newInstanceId(): string {
  return crypto.randomBytes(16).toString('hex')
}

/** `_sync_meta` が無ければ作る（冪等）。 */
export function ensureSyncMetaTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _sync_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `)
}

/** `_sync_meta` の1つの鍵を読む。表も鍵も無ければ `null`。 */
export function readSnsMeta(
  db: Database.Database,
  key: SnsMetaKey | string
): string | null {
  try {
    const row = db
      .prepare(`SELECT value FROM _sync_meta WHERE key = ?`)
      .get(key) as { value: string } | undefined
    return row?.value ?? null
  } catch {
    // `_sync_meta` がまだ無い DB（旧版より前）。無いことと空であることを
    // 呼ぶ側で区別する必要が無いので、例外にはしない
    return null
  }
}

/** `_sync_meta` の1つの鍵を読んで整数にする。読めなければ `null`。 */
export function readSnsMetaNumber(
  db: Database.Database,
  key: SnsMetaKey | string
): number | null {
  const text = readSnsMeta(db, key)
  if (text === null) return null
  const value = Number(text)
  return Number.isFinite(value) ? value : null
}

/** `_sync_meta` の1つの鍵を書く（`_sync_meta` が無ければ作る）。 */
export function writeSnsMeta(
  db: Database.Database,
  key: SnsMetaKey | string,
  value: string | number
): void {
  ensureSyncMetaTable(db)
  // **同じ値なら書かない**（`WHERE`）。値が変わらないのに毎回書き換えると、
  // 「この同期で手元は動いたか」が見分けられなくなる（`src/sync/idle.ts`）
  db.prepare(
    `INSERT INTO _sync_meta (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value
      WHERE value <> excluded.value`
  ).run(key, String(value))
}

/**
 * 旧版（v0.20 まで）が書いていた `sns.deleteProtected` の鍵。
 *
 * `TableConfig.deleteProtected` を落としたので、もう誰も読まない。残っていても
 * 害は無いが、読まれない設定が残るのは紛らわしいので移行のときに消す。
 */
const LEGACY_DELETE_PROTECTED_KEY = 'sns.deleteProtected'

/** 読まれなくなった `sns.deleteProtected` を消す（無ければ何もしない）。 */
export function dropLegacyDeleteProtected(db: Database.Database): void {
  try {
    db.prepare(`DELETE FROM _sync_meta WHERE key = ?`).run(
      LEGACY_DELETE_PROTECTED_KEY
    )
  } catch {
    // `_sync_meta` がまだ無い DB。消すものも無い
  }
}

/** `_sns_clock.lamport`。行が無ければ `null`（§3.10 の「仕掛けの欠け」）。 */
export function readClockLamport(db: Database.Database): number | null {
  try {
    const row = db.prepare(`SELECT lamport FROM _sns_clock`).get() as
      { lamport: number | bigint } | undefined
    return row === undefined ? null : Number(row.lamport)
  } catch {
    return null
  }
}

/** `_sns_clock.instanceId`。行が無ければ `null`。 */
export function readClockInstanceId(db: Database.Database): string | null {
  try {
    const row = db.prepare(`SELECT instanceId FROM _sns_clock`).get() as
      { instanceId: string } | undefined
    return row?.instanceId ?? null
  } catch {
    return null
  }
}
