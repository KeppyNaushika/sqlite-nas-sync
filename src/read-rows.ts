/**
 * 他のクライアントの行を読む（issue #46）。
 *
 * NAS 上のコピーと手元の DB から、1つの表の版を読む。コピーは同期と同じく一時フォルダへ
 * 写し、整合性を検査してから読む。手元の DB は読み取り専用で開く。
 *
 * 戻り値の形を公開の契約とし、コピーのファイル形式（内部テーブルの名前や列）は契約にしない。
 *
 * @module read-rows
 */
import { existsSync } from 'fs'
import Database from 'better-sqlite3'
import {
  ReadRowsLatest,
  ReadRowsOptions,
  ReadRowsResult,
  ReadRowsSource,
  ReadRowsVersion,
} from './types'
import { listRemoteClients, openRemoteDbViaLocalCopy } from './nas'
import { ROWS_FORMAT, readSnsFormat } from './rows/import'
import { RowVersion, SqlValue, ValueOrdering } from './rows/versions'
import { VERSION_COLUMNS } from './rows/schema'
import { escapeIdentifier, isSameIdentifier } from './setup/sql'

/** 1つのソースから読んだ、主キーごとの版。 */
interface SourceVersion {
  version: RowVersion
  values: Record<string, unknown>
}

interface ColumnInfo {
  name: string
  pk: number
}

/**
 * NAS 上の全部のコピーと、指定した手元の DB から、1つの表の行を読む。
 *
 * - `rows` は、ソースごとに主キーごとの版を1つずつ返す。そのソースの行の版と削除の版のうち強い方で、削除の版なら `deleted` が真になる
 * - `latest` は、全部のソースを併合したときに主キーごとに勝つ版である。順序の規則は同期と同じ
 * - 統合で隠れているかどうかは返さない。それは手元の作り直しの出力で、コピーには無い
 * - 読めなかったソース、形式が違うソース、その表や列が無いソースは、`sources` に `ok: false` と理由を入れて返し、`rows` と `latest` には入れない
 *
 * 結果は呼んだ時点のスナップショットである。まだコピーを NAS に置いていないクライアントの行と、
 * `localDbPaths` に渡していない DB の行は入らない。
 *
 * @throws `nasPath` のフォルダが無い場合。NAS がつながっていないか、パスが違う。
 * 空の結果を返すと、他のクライアントの行が無いのか読めなかったのかを区別できない
 */
export async function readRows(
  options: ReadRowsOptions
): Promise<ReadRowsResult> {
  if (!existsSync(options.nasPath)) {
    throw new Error(`nasPath のフォルダが無い: ${options.nasPath}`)
  }
  const sources: ReadRowsSource[] = []
  const rows: ReadRowsVersion[] = []
  const perSource: { path: string; versions: Map<string, SourceVersion> }[] = []

  const read = (
    db: Database.Database,
    path: string,
    clientId: string | null
  ): void => {
    try {
      const versions = readSource(db, options.table, options.columns)
      sources.push({ path, clientId, ok: true })
      perSource.push({ path, versions })
      for (const [id, entry] of versions) {
        rows.push({
          id,
          values: entry.values,
          deleted: entry.version.kind === 'delete',
          source: path,
        })
      }
    } catch (error) {
      sources.push({
        path,
        clientId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  for (const remote of listRemoteClients(options.nasPath, '')) {
    const handle = await openRemoteDbViaLocalCopy(remote.filePath)
    if (handle === null) {
      sources.push({
        path: remote.filePath,
        clientId: remote.clientId,
        ok: false,
        error: 'コピーを写せないか、開けないか、整合性の検査に通らなかった',
      })
      continue
    }
    try {
      read(handle.db, remote.filePath, remote.clientId)
    } finally {
      handle.cleanup()
    }
  }

  for (const path of options.localDbPaths ?? []) {
    let db: Database.Database
    try {
      db = new Database(path, { readonly: true, fileMustExist: true })
    } catch (error) {
      sources.push({
        path,
        clientId: null,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
      continue
    }
    try {
      read(db, path, null)
    } finally {
      db.close()
    }
  }

  return { sources, rows, latest: mergeLatest(perSource) }
}

/** 1つのソースから、主キーごとに強い方の版を読む。 */
function readSource(
  db: Database.Database,
  table: string,
  wanted: string[] | undefined
): Map<string, SourceVersion> {
  const format = readSnsFormat(db)
  if (format !== ROWS_FORMAT) {
    throw new Error(
      `同期の形式が違う（sns-format=${format ?? 'なし'}、読めるのは ${ROWS_FORMAT}）`
    )
  }
  const rowsTable = (
    db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? COLLATE NOCASE`
      )
      .get(`_sns_rows_${table}`) as { name: string } | undefined
  )?.name
  if (rowsTable === undefined) throw new Error(`表 ${table} が無い`)

  const columns = db.pragma(
    `table_info(${escapeIdentifier(rowsTable)})`
  ) as ColumnInfo[]
  const versionNames = Object.values(VERSION_COLUMNS) as string[]
  const userColumns = columns.filter(
    (column) =>
      !versionNames.some((name) => isSameIdentifier(name, column.name))
  )
  const primaryKey = userColumns.find((column) => column.pk > 0)
  if (primaryKey === undefined) throw new Error(`表 ${table} に主キーが無い`)
  const selected =
    wanted === undefined
      ? userColumns.map((column) => column.name)
      : wanted.map((name) => {
          const found = userColumns.find((column) =>
            isSameIdentifier(column.name, name)
          )
          if (found === undefined) {
            throw new Error(`表 ${table} に列 ${name} が無い`)
          }
          return found.name
        })

  const versions = new Map<string, SourceVersion>()
  const ordering = new ValueOrdering({ memoize: true })
  try {
    const keep = (id: string, entry: SourceVersion): void => {
      const held = versions.get(id)
      if (
        held === undefined ||
        ordering.compareVersions(entry.version, held.version) > 0
      ) {
        versions.set(id, entry)
      }
    }
    const pk = escapeIdentifier(primaryKey.name)
    const records = db
      .prepare(
        `SELECT ${[
          `${pk} AS "_sns_key"`,
          ...selected.map((name) => escapeIdentifier(name)),
          ...versionNames.map((name) => escapeIdentifier(name)),
        ].join(', ')} FROM ${escapeIdentifier(rowsTable)}`
      )
      .all() as Record<string, unknown>[]
    for (const record of records) {
      const id = String(record._sns_key)
      keep(id, {
        version: versionOf(table, id, 'row', record),
        values: Object.fromEntries(
          selected.map((name) => [name, record[name]])
        ),
      })
    }
    const tombstones = db
      .prepare(
        `SELECT "recordId", ${versionNames
          .map((name) => escapeIdentifier(name))
          .join(', ')}
           FROM "_tombstone" WHERE "tableName" = ? COLLATE NOCASE`
      )
      .all(table) as Record<string, unknown>[]
    for (const record of tombstones) {
      const id = String(record.recordId)
      keep(id, { version: versionOf(table, id, 'delete', record), values: {} })
    }
  } finally {
    ordering.close()
  }
  return versions
}

function versionOf(
  table: string,
  id: string,
  kind: 'row' | 'delete',
  record: Record<string, unknown>
): RowVersion {
  return {
    table,
    id,
    kind,
    ts: record[VERSION_COLUMNS.ts] as SqlValue,
    lamport: Number(record[VERSION_COLUMNS.lamport]),
    instance: String(record[VERSION_COLUMNS.instance]),
  }
}

/** 全部のソースを併合し、主キーごとに勝つ版を選ぶ。 */
function mergeLatest(
  perSource: { path: string; versions: Map<string, SourceVersion> }[]
): ReadRowsLatest[] {
  const winners = new Map<string, SourceVersion>()
  const ordering = new ValueOrdering({ memoize: true })
  try {
    for (const source of perSource) {
      for (const [id, entry] of source.versions) {
        const held = winners.get(id)
        if (
          held === undefined ||
          ordering.compareVersions(entry.version, held.version) > 0
        ) {
          winners.set(id, entry)
        }
      }
    }
  } finally {
    ordering.close()
  }
  return [...winners]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([id, entry]) => ({
      id,
      values: entry.values,
      deleted: entry.version.kind === 'delete',
    }))
}
