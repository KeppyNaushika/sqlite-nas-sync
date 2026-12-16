/**
 * 記録できなかった変更を見つける（`docs/principles.md` 付則5、設計書 §3.11）。
 *
 * アプリが表を作り直すと、トリガーも一緒に消える。次の `setupSync` までの変更は記録されない。
 * ここでは、トリガーの無かった表について、ライブラリが最後に把握していたユーザーテーブルの内容と今の内容を比べ、差を返す。
 * 記録するのは `src/rows/migrate.ts` である。
 *
 * 最後に把握していた内容は、最後に反映したときのスキーマの文（`_sns_schema`）と今の版の集合から、作り直しと同じ計算で求める。
 * 今のスキーマで計算すると、作り直しで足した `UNIQUE` などの制約で統合や置けない行が決まり、作り直す前の内容と食い違う。
 *
 * 反映していない取り込みのある表（`_sns_pending`）と、その子孫の表では比べない。
 * 取り込みが版を上書きしているので、反映していた時点の版はもう無く、差に取り込んだ変更が混ざる。
 *
 * @module rows/unrecorded
 * @internal
 */

import Database from 'better-sqlite3'
import { escapeIdentifier, foldIdentifier } from '../setup/sql'
import {
  LastKnownTable,
  deriveLastKnown,
  foreignKeysOf,
  sameValue,
} from './rebuild-plan'
import {
  RowsTableSpec,
  VERSION_COLUMNS,
  rowsTableName,
  syncedColumns,
} from './schema'
import { conflictLookupStale, rowsTriggerNames } from './triggers'
import { SqlValue, ValueOrdering } from './versions'
import { SyncWarning } from '../types'
import { warning } from '../warnings'

/** 表1つ分の、記録できなかった変更。 */
export interface UnrecordedTable {
  name: string
  /**
   * 比べたか。反映していない取り込みがあるか、計算できなかったときは `false` で、
   * `changed` と `deleted` は空になる
   */
  compared: boolean
  /** 内容が変わった行と増えた行。ユーザーテーブルの主キーの値の正規形 */
  changed: Set<string>
  /** 消えた行。真の id の正規形。統合されていた行は、後ろに隠れていた主キーも含む（原則3） */
  deleted: string[]
}

/** {@link findUnrecordedChanges} の結果。 */
export interface UnrecordedReport {
  /** トリガーが無かったか、列の形か一意の索引が変わった表 */
  tables: Map<string, UnrecordedTable>
  warnings: SyncWarning[]
}

/**
 * 記録できなかった変更を見つける。**DB は読むだけ**。
 *
 * 対象は、`_sns_rows_<表>` があって、トリガー4本のどれかが無いか、列の形が変わったか、一意の索引が変わった表である。
 * 列の形が変わった表も、新しい列への書き込みはトリガーに載っていない。
 * 一意の索引が変わった表では、`REPLACE` が新しい索引で消した行がトリガーに載っていない（設計書 §3.4.1）。
 * `_sns_rows_<表>` の列の形をそろえる前に呼ぶこと。最後に把握していた内容は、古い形の版から計算する。
 *
 * @param db 同期するローカル DB
 * @param specs 同期する表。名前は畳んだもの
 * @param pending 反映していない取り込みのある表。内部テーブルを作る前に {@link readPendingTables} で読んだもの
 */
export function findUnrecordedChanges(
  db: Database.Database,
  specs: readonly RowsTableSpec[],
  pending: ReadonlySet<string>
): UnrecordedReport {
  const report: UnrecordedReport = { tables: new Map(), warnings: [] }
  const synced = specs
    .map((spec) => spec.name)
    .filter((name) => tableExists(db, rowsTableName(name)))
  const triggers = new Set(
    (
      db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`)
        .all() as { name: string }[]
    ).map((row) => row.name)
  )
  const specByName = new Map(specs.map((spec) => [spec.name, spec]))
  const candidates = synced.filter(
    (name) =>
      rowsTriggerNames(name).some((trigger) => !triggers.has(trigger)) ||
      shapeChanged(db, name) ||
      lookupStale(db, specByName.get(name) as RowsTableSpec)
  )
  if (candidates.length === 0) return report

  const schemaDb = new Database(':memory:')
  try {
    try {
      createLastSchema(db, schemaDb, synced)
    } catch (error) {
      for (const name of candidates) {
        report.tables.set(name, notCompared(name))
      }
      report.warnings.push(
        warning(
          'unrecordedChangesSkipped',
          `表 ${candidates.join(', ')} はトリガーが記録しなかった変更があり得るが、最後に反映したときのスキーマを読めないので、その変更を記録しなかった: ${String(error)}`,
          { tables: candidates, reason: 'schemaUnreadable' }
        )
      )
      return report
    }

    const eligible: string[] = []
    for (const name of candidates) {
      const blocked = [name, ...ancestorsOf(schemaDb, synced, name)].filter(
        (table) => pending.has(table)
      )
      if (blocked.length === 0) {
        eligible.push(name)
        continue
      }
      report.tables.set(name, notCompared(name))
      report.warnings.push(
        warning(
          'unrecordedChangesSkipped',
          `表 ${name} はトリガーが記録しなかった変更があり得るが、表 ${blocked.join(', ')} に反映していない取り込みがあるので、その変更を記録しなかった。その変更は戻ることがある`,
          { tables: [name], reason: 'pendingImport', pendingTables: blocked }
        )
      )
    }
    if (eligible.length === 0) return report

    const lastKnown = deriveLastKnown(db, schemaDb, synced, eligible)
    const values = new ValueOrdering({ memoize: true })
    try {
      for (const name of eligible) {
        const last = lastKnown.get(name)
        if (last === undefined) {
          report.tables.set(name, notCompared(name))
          continue
        }
        const table = compare(db, last, values)
        report.tables.set(name, table)
        if (table.changed.size > 0 || table.deleted.length > 0) {
          report.warnings.push(
            warning(
              'unrecordedChangesRecorded',
              `表 ${name} でトリガーが記録しなかった変更を記録した（内容が変わった行と増えた行 ${table.changed.size} 行、消えた行 ${table.deleted.length} 行）`,
              {
                table: name,
                changed: table.changed.size,
                deleted: table.deleted.length,
              }
            )
          )
        }
      }
    } finally {
      values.close()
    }
    return report
  } finally {
    schemaDb.close()
  }
}

/** 一意の索引の衝突を探すトリガーが古いか。表の形が読めないときは、ここでは決めない（トリガーを作るときに例外になる） */
function lookupStale(db: Database.Database, spec: RowsTableSpec): boolean {
  try {
    return conflictLookupStale(db, spec)
  } catch {
    return false
  }
}

function notCompared(name: string): UnrecordedTable {
  return { name, compared: false, changed: new Set(), deleted: [] }
}

/**
 * 最後に反映したときの `CREATE TABLE` と索引の文を `schemaDb` に作る。
 *
 * `_sns_schema` に文が無い表は、今の文を使う。この版より前から使っている DB では、最初の反映まで文が無い。
 */
function createLastSchema(
  db: Database.Database,
  schemaDb: Database.Database,
  tables: readonly string[]
): void {
  const stored = new Map<string, { ddl: string; indexes: string[] }>()
  if (tableExists(db, '_sns_schema')) {
    for (const row of db
      .prepare(`SELECT tableName, ddl, indexes FROM _sns_schema`)
      .all() as { tableName: string; ddl: string; indexes: string }[]) {
      stored.set(row.tableName, {
        ddl: row.ddl,
        indexes: JSON.parse(row.indexes) as string[],
      })
    }
  }
  const ddlOf = db.prepare(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`
  )
  const indexesOf = db.prepare(
    `SELECT sql FROM sqlite_master
      WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`
  )
  for (const table of tables) {
    const last = stored.get(table) ?? {
      ddl: (ddlOf.get(table) as { sql: string }).sql,
      indexes: (indexesOf.all(table) as { sql: string }[]).map(
        (row) => row.sql
      ),
    }
    schemaDb.exec(last.ddl)
    for (const index of last.indexes) schemaDb.exec(index)
  }
}

/**
 * 反映していない取り込みのある表。`_sns_pending` の無い DB では `_sns_dirty` で代える。
 *
 * **内部テーブルを作る前に読むこと。** 作ったあとは、この版より前の DB でも空の `_sns_pending` があり、`_sns_dirty` で代えられない。
 */
export function readPendingTables(db: Database.Database): Set<string> {
  const source = tableExists(db, '_sns_pending')
    ? '_sns_pending'
    : tableExists(db, '_sns_dirty')
      ? '_sns_dirty'
      : null
  if (source === null) return new Set()
  return new Set(
    (
      db.prepare(`SELECT tableName FROM ${escapeIdentifier(source)}`).all() as {
        tableName: string
      }[]
    ).map((row) => row.tableName)
  )
}

/** 外部キーで辿れる祖先の、同期する表。 */
function ancestorsOf(
  schemaDb: Database.Database,
  tables: readonly string[],
  table: string
): string[] {
  const known = new Set(tables)
  const found = new Set<string>()
  const visit = (name: string): void => {
    for (const key of foreignKeysOf(schemaDb, name)) {
      const parent = key.parentTable
      if (!known.has(parent) || parent === table || found.has(parent)) continue
      found.add(parent)
      visit(parent)
    }
  }
  visit(table)
  return [...found]
}

/** 列の形が `_sns_rows_<表>` と違うか（生成列と版の列を除いて、名前を畳んで比べる）。 */
function shapeChanged(db: Database.Database, table: string): boolean {
  const app = new Set(
    syncedColumns(db, table).map((column) => foldIdentifier(column.name))
  )
  const versionNames = new Set(
    Object.values(VERSION_COLUMNS).map((name) => foldIdentifier(name))
  )
  const held = new Set(
    (
      db.pragma(`table_info(${escapeIdentifier(rowsTableName(table))})`) as {
        name: string
      }[]
    )
      .map((column) => foldIdentifier(column.name))
      .filter((name) => !versionNames.has(name))
  )
  if (app.size !== held.size) return true
  for (const name of app) if (!held.has(name)) return true
  return false
}

/**
 * 最後に把握していた内容と、今のユーザーテーブルを比べる。
 *
 * 比べる列は、両方にある列だけである。削除した列は値の変更ではなく、増えた列は列の増減の追従が書き直す。
 */
function compare(
  db: Database.Database,
  last: LastKnownTable,
  values: ValueOrdering
): UnrecordedTable {
  const current = syncedColumns(db, last.name)
  const currentByFold = new Map(
    current.map((column) => [foldIdentifier(column.name), column.name])
  )
  const pairs = last.columns
    .map((column) => ({
      last: column,
      now: currentByFold.get(foldIdentifier(column)),
    }))
    .filter((pair): pair is { last: string; now: string } => !!pair.now)
  const primaryKey = currentByFold.get(foldIdentifier(last.primaryKey))
  if (primaryKey === undefined) {
    // 主キーの列名が変わった表は、列の増減の追従が例外にする
    return notCompared(last.name)
  }

  const lastRows = new Map<string, Record<string, SqlValue>>()
  for (const row of last.rows) {
    lastRows.set(values.idKey(row[last.primaryKey] ?? null), row)
  }
  const statement = db.prepare(`SELECT * FROM ${escapeIdentifier(last.name)}`)
  statement.safeIntegers(true)
  const changed = new Set<string>()
  const seen = new Set<string>()
  for (const row of statement.iterate() as Iterable<Record<string, SqlValue>>) {
    const key = values.idKey(row[primaryKey] ?? null)
    seen.add(key)
    const before = lastRows.get(key)
    if (
      before === undefined ||
      pairs.some(
        (pair) => !sameValue(before[pair.last] ?? null, row[pair.now] ?? null)
      )
    ) {
      changed.add(key)
    }
  }
  const deleted: string[] = []
  for (const key of lastRows.keys()) {
    if (seen.has(key)) continue
    const trueId = last.trueIdOf.get(key) ?? key
    deleted.push(trueId, ...(last.hiddenBehind.get(trueId) ?? []))
  }
  return { name: last.name, compared: true, changed, deleted }
}

function tableExists(db: Database.Database, name: string): boolean {
  return (
    db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(name) !== undefined
  )
}
