/**
 * DB から同期の仕組み（トリガーと内部の表）を取り除く。
 *
 * `setupSync` はアプリの DB の中にトリガーと内部の表を作る。同期をやめたあとも残すと、
 * アプリの書き込みのたびにトリガーが内部の表を書き、誰も刈らない記録が伸び続ける。
 * トリガーの時刻列の検査（前提 P15）も、アプリの書き込みを縛り続ける。
 *
 * 取り除く対象は、このライブラリが作るものに限る。
 *
 * | 種類 | 名前 | 作るところ |
 * | --- | --- | --- |
 * | トリガー | `_sns_` で始まるもの | `rows/triggers.ts` |
 * | トリガー（旧方式） | `_changelog_after_{insert,update,delete}_` で始まるもの | `rows/migrate.ts` の `dropLegacyTriggers`・`dropHeartbeat` が落とすもの |
 * | 表 | `_sns_` で始まるもの | `rows/schema.ts`（`_sns_` は予約接頭辞） |
 * | 表 | `_tombstone`・`_changelog` | `rows/schema.ts` |
 * | 表 | `_changelog_prune` | `changelog.ts` |
 * | 表 | `_sync_state`・`_sync_meta` | `setup/rows-ledgers.ts`・`rows/meta.ts` |
 * | 表（旧方式） | `_id_merge`・`_heartbeat` | `rows/migrate.ts` が落とすもの |
 *
 * 索引（`idx_sns_shown_shown`・`idx_changelog_id`）と、`_changelog` の `sqlite_sequence` の
 * 行は、表を落とすと SQLite が一緒に消す。アプリの表とその行には触らない。
 *
 * **規則の正本は {@link REMOVE_SYNC_QUERY} の SQL である。** `removeSync` も同じ条件で選ぶ。
 * Node を使えない保守の手順（sqlite3 CLI など）でも同じものを取り除けるよう、公開の契約にしている。
 * 名前は大文字と小文字を区別して比べる。ライブラリが作る名前はこの綴りだけだからである。
 *
 * @module teardown
 */

import Database from 'better-sqlite3'

/**
 * このライブラリのトリガーか（`sqlite_master.name` を `name` として書いた条件）。
 *
 * `_sns_` で始まるもの、旧方式の `_changelog_after_{insert,update,delete}_` で始まるもの。
 * `LIKE` は大文字と小文字を区別せず `_` を1文字に当てるので使わず、`substr` で前を比べる。
 */
const TRIGGER_CONDITION = `(substr(name, 1, 5) = '_sns_'
    OR substr(name, 1, 24) = '_changelog_after_insert_'
    OR substr(name, 1, 24) = '_changelog_after_update_'
    OR substr(name, 1, 24) = '_changelog_after_delete_')`

/**
 * このライブラリの表か。
 *
 * `_sns_` で始まるもの、`_tombstone`・`_changelog`・`_changelog_prune`・`_sync_state`・`_sync_meta`、
 * 旧方式の `_id_merge`・`_heartbeat`。
 */
const TABLE_CONDITION = `(substr(name, 1, 5) = '_sns_'
    OR name IN ('_tombstone', '_changelog', '_changelog_prune', '_sync_state',
                '_sync_meta', '_id_merge', '_heartbeat'))`

/**
 * このライブラリが使ったことのある DB か。
 *
 * どの版の `setupSync` も、旧方式なら `_sync_state`、案A なら `_sync_meta` と `_sns_` の表を作る。
 * どれも無い DB では、`_changelog` などの名前の表があってもアプリのものなので触らない。
 */
const USED_CONDITION = `EXISTS (SELECT 1 FROM sqlite_master
    WHERE type = 'table'
      AND (substr(name, 1, 5) = '_sns_' OR name IN ('_sync_state', '_sync_meta')))`

/** 取り除くものを、種類・名前・順で並べる SQL（`removeSync` が使う）。 */
const TARGETS_SQL = `SELECT 'TRIGGER' AS kind, name, 1 AS ord FROM sqlite_master
    WHERE type = 'trigger' AND ${TRIGGER_CONDITION} AND ${USED_CONDITION}
  UNION ALL
  SELECT 'VIEW' AS kind, name, 2 AS ord FROM sqlite_master
    WHERE type = 'view' AND substr(name, 1, 5) = '_sns_' AND ${USED_CONDITION}
  UNION ALL
  SELECT 'TABLE' AS kind, name, 3 AS ord FROM sqlite_master
    WHERE type = 'table' AND ${TABLE_CONDITION} AND ${USED_CONDITION}`

/**
 * DB から同期の仕組みを取り除く `DROP` 文を、1行に1文ずつ返す `SELECT` 文。
 *
 * 結果は `BEGIN;`、トリガーの `DROP TRIGGER`、ビューの `DROP VIEW`、表の `DROP TABLE`、`COMMIT;` の順に並ぶ。
 * このライブラリが使ったことのない DB では1行も返さない。
 * 取り除く対象の規則はこの文が正本で、{@link removeSync} も同じ条件で選ぶ。
 *
 * Node を使えない保守の手順では、sqlite3 CLI で結果をそのまま同じ DB へ流す。
 *
 * ```sh
 * sqlite3 local.sqlite "$QUERY" | sqlite3 local.sqlite
 * ```
 *
 * 流す前に、その DB を開いている同期のインスタンスを閉じること。
 */
export const REMOVE_SYNC_QUERY = `SELECT stmt FROM (
  SELECT 0 AS ord, '' AS name, 'BEGIN;' AS stmt WHERE ${USED_CONDITION}
  UNION ALL
  SELECT ord, name,
         'DROP ' || kind || ' IF EXISTS "' || replace(name, '"', '""') || '";' AS stmt
    FROM (${TARGETS_SQL})
  UNION ALL
  SELECT 4 AS ord, '' AS name, 'COMMIT;' AS stmt WHERE ${USED_CONDITION}
) ORDER BY ord, name`

/**
 * DB から同期の仕組みを取り除く。
 *
 * 1つのトランザクションで行うので、途中で失敗したら何も変わらない。トリガーを先に、
 * 表を後に落とす。このライブラリが使ったことのない DB では何もしない。
 * 取り除く対象は {@link REMOVE_SYNC_QUERY} と同じである。
 *
 * **この DB に対する `SyncInstance` を閉じてから呼ぶこと**（`SyncInstance.close()`）。
 * 動いているインスタンスは、取り除いた表とトリガーを作り直す。
 *
 * 取り除いた DB で、同じ `nasPath` に同じ `clientId` のまま `setupSync` し直すと、NAS 上の
 * 自分のコピーより手元の記録が古いので、バックアップから戻した DB として警告が出る。
 * 同期に戻すなら、別の `clientId` を使うか、別の `nasPath` で始めること。
 *
 * @param dbPath 取り除く DB のパス
 * @returns 取り除いたトリガー・ビュー・表の名前（この順）。何も無ければ空の配列
 */
export function removeSync(dbPath: string): string[] {
  const db = new Database(dbPath)
  try {
    return removeSyncFrom(db)
  } finally {
    db.close()
  }
}

/**
 * 開いている接続の DB から同期の仕組みを取り除く（{@link removeSync} と `consolidate` が使う）。
 * @internal
 */
export function removeSyncFrom(db: Database.Database): string[] {
  const targets = db
    .prepare<[], { kind: string; name: string }>(
      `SELECT kind, name FROM (${TARGETS_SQL}) ORDER BY ord, name`
    )
    .all()
  if (targets.length === 0) return []
  const script = db.prepare<[], string>(REMOVE_SYNC_QUERY).pluck().all()
  db.exec(script.join('\n'))
  return targets.map((target) => target.name)
}
