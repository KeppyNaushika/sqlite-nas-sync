/**
 * 外部での複製・復元・書き換えの検出（設計書 `docs/rows-table-design.md` §3.10）。
 *
 * 案A は「手元の lamport は二度と後戻りしない」ことに寄りかかっている。
 * ファイルを丸ごと差し替えられると、その約束だけが黙って破れる ——
 * 同じ `instanceId` で同じ lamport が名乗り直され、**中身の違う2つの版が
 * 同じ鍵**を持つ（不変条件 U の破れ）。ここで見るのは3つである。
 *
 * | 検出 | 条件 | いつ見るか |
 * | --- | --- | --- |
 * | 復元・巻き戻り | NAS 上の**自分の写し**の `sns.lastLamport` より手元の `lamport` が小さい、または `sns.generation` が写しより小さい | その同期回の**取り込みより前**（H） |
 * | 仕掛けの欠け | トリガーが無い・`_sns_clock` の行が無い・`_sns_tick` の行が足りない・`_sns_rebuilding` に行が残っている | 同期の段階0（`setupSync` は確かめずに毎回取り付け直す） |
 * | 写しの取り合い | NAS 上の自分の写しの `sns.instanceId` が自分のものでない | **その回に自分が写しを書いたあと**だけ |
 *
 * **取り込みより前に見る理由**（H）: 取り込みは `_sns_clock.lamport` を相手の値まで
 * 引き上げる。引き上げたあとで比べると、巻き戻った手元の lamport が写しの値を
 * 追い越してしまい、**証拠が消える**。
 *
 * **写しを書いたあとだけ見る理由**: `instanceId` は `setupSync` のたびに作り直すので、
 * 前回の自分が書いた写しの `instanceId` は当然いまの自分と違う。自分が書いた
 * 直後に読んで初めて、「自分以外が同じファイル名へ書いている」ことが言える。
 *
 * @module rows/restore-detect
 * @internal
 */
import * as fs from 'fs'
import * as path from 'path'
import Database from 'better-sqlite3'
import { fullMergeCursor } from '../changelog'
import { openRemoteDbViaLocalCopy } from '../nas'
import type { SyncWorker } from '../worker-host'
import { escapeIdentifier } from '../setup/sql'
import {
  SNS_META_KEYS,
  readClockInstanceId,
  readClockLamport,
  readSnsMeta,
  readSnsMetaNumber,
  writeSnsMeta,
} from './meta'
import { RowsTableSpec, VERSION_COLUMNS, rowsTableName } from './schema'
import { canonicalTableSpecs } from './table-name'
import { allRowsTriggerNames } from './triggers'

/* ------------------------------------------------------------------ *
 * 仕掛けの欠け
 * ------------------------------------------------------------------ */

/** 仕掛けの欠けの種類。 */
type RowsMachineryIssueKind =
  | 'missing-rows-table'
  | 'missing-trigger'
  | 'missing-clock-row'
  | 'missing-tick-row'
  | 'missing-tombstone-columns'
  | 'rebuilding-leftover'

/** 見つかった欠け1つ。 */
interface RowsMachineryIssue {
  kind: RowsMachineryIssueKind
  /** その表（表に依らない欠けでは `undefined`） */
  table?: string
  /** 無かったものの名前（トリガー名など） */
  name?: string
  message: string
}

/** {@link checkRowsMachinery} の結果。 */
interface RowsMachineryReport {
  issues: RowsMachineryIssue[]
  /** 何か足りない（`setupSync` で作り直すべき） */
  needsRepair: boolean
  /** `_sns_rebuilding` に行が残っている */
  rebuildingLeftover: boolean
}

/**
 * 仕掛けが揃っているかを見る（設計書 §3.10）。**直しはしない**。
 *
 * ここを黙って通すと、トリガーが消えた DB では**アプリの書き込みが1つも
 * 事実にならない**まま同期が回り続け、他端末から見て「何も変えていない端末」に
 * なる。`_sns_clock` の行が無い場合はアプリの書き込みが NOT NULL で落ちるので
 * 気づけるが、旗の残りは静かなので必ず見る。
 */
export function checkRowsMachinery(
  db: Database.Database,
  tables: (RowsTableSpec | string)[]
): RowsMachineryReport {
  const issues: RowsMachineryIssue[] = []
  // 表の名前は入り口で畳む（`src/rows/table-name.ts`）
  const specs = canonicalTableSpecs(db, tables)

  if (!tableExists(db, '_sns_clock') || readClockLamport(db) === null) {
    issues.push({
      kind: 'missing-clock-row',
      message: `_sns_clock に行が無い。このままではアプリケーションの書き込みが NOT NULL の制約で失敗する`,
    })
  }

  const triggerNames = new Set(
    (
      db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`)
        .all() as { name: string }[]
    ).map((row) => row.name)
  )
  for (const spec of specs) {
    if (!tableExists(db, rowsTableName(spec.name))) {
      issues.push({
        kind: 'missing-rows-table',
        table: spec.name,
        name: rowsTableName(spec.name),
        message: `${rowsTableName(spec.name)} が無い`,
      })
    }
    for (const name of allRowsTriggerNames(spec.name)) {
      if (triggerNames.has(name)) continue
      issues.push({
        kind: 'missing-trigger',
        table: spec.name,
        name,
        message: `トリガー ${name} が無い。このままではこの表の変更が他のクライアントへ届かない`,
      })
    }
    if (!hasTickRow(db, spec.name)) {
      issues.push({
        kind: 'missing-tick-row',
        table: spec.name,
        message:
          `_sns_tick に ${spec.name} の行が無い。` +
          `このままでは、ユーザーテーブルへの反映を計算している間に書かれた変更を見落とすことがある`,
      })
    }
  }

  // `_tombstone` に版の3列が無いと、**アプリの DELETE がその場で落ちる**
  // （トリガーが `_sns_ts` へ書こうとする）。外で `_tombstone` を作り直した
  // DB がこの形になる
  const tombstoneMissing = missingTombstoneColumns(db)
  if (tombstoneMissing.length > 0) {
    issues.push({
      kind: 'missing-tombstone-columns',
      name: tombstoneMissing.join(', '),
      message:
        `_tombstone に版の列 ${tombstoneMissing.join(', ')} が無い。` +
        `このままでは削除のトリガーが落ち、アプリの DELETE ごと失敗する`,
    })
  }

  const rebuildingLeftover = countRebuildingRows(db) > 0
  if (rebuildingLeftover) {
    issues.push({
      kind: 'rebuilding-leftover',
      message:
        `_sns_rebuilding に行が残っている。前回の同期がユーザーテーブルへの反映の途中で止まった可能性がある。` +
        `残っている間、アプリケーションの変更は他のクライアントへ届かない`,
    })
  }
  return { issues, needsRepair: issues.length > 0, rebuildingLeftover }
}

/**
 * `_sns_rebuilding` の残りを消す（§3.10 の I）。消したら `true`。
 *
 * **トリガーを作る前に**呼ぶこと。
 * 旗が立ったままトリガーを作ると、番人が効いてアプリの書き込みが版にならないまま、警告も出ずに同期が回る。
 * `setupSync` と同期の段階0 は、`migrateToRows` の直前にこれを呼ぶ。
 */
export function clearRebuildingFlag(db: Database.Database): boolean {
  if (!tableExists(db, '_sns_rebuilding')) return false
  return db.prepare(`DELETE FROM _sns_rebuilding`).run().changes > 0
}

/* ------------------------------------------------------------------ *
 * 復元・巻き戻り・写しの取り合い
 * ------------------------------------------------------------------ */

/** NAS 上の自分の写しの在りか。 */
interface RowsCopyLocation {
  /** NAS の共有ディレクトリ */
  nasPath: string
  /** 自分のクライアント id（写しは `client-<id>.sqlite`） */
  clientId: string
  /** 一時コピーを置くディレクトリ（省略すると `os.tmpdir()` 配下） */
  tmpDir?: string
}

/** 復元・巻き戻りの種類。 */
type RowsRestoreIssueKind =
  'lamport-behind-copy' | 'generation-behind-copy' | 'copy-unreadable'

/** 見つかった巻き戻り1つ。 */
interface RowsRestoreIssue {
  kind: RowsRestoreIssueKind
  message: string
  /** 警告の `detail` に載せる値 */
  detail: Record<string, unknown>
}

/** {@link checkRestoreBeforeImport} の結果。 */
interface RowsRestoreReport {
  issues: RowsRestoreIssue[]
  /** 復元・巻き戻りと判断した（`lamport` か `generation` が写しより後ろ） */
  restored: boolean
  /** 写しがそもそも無かった（初回起動） */
  copyMissing: boolean
  /** 手元の `_sns_clock.lamport` */
  localLamport: number | null
  /** NAS 上の自分のコピーの `sns.lastLamport`（読めなければ `null`） */
  copyLastLamport: number | null
  /**
   * NAS 上の自分のコピーを読んだ相手の読み位置の上限（コピーの {@link fullMergeCursor}）。
   * コピーが無い・読めなければ 0
   */
  copyCursorLimit: number
}

/**
 * 復元・巻き戻りを見る（設計書 §3.10）。**その同期回の取り込みより前に呼ぶこと。**
 *
 * 比べる相手は NAS 上の**自分の**写しである。他端末の写しと比べても意味が無い
 * （lamport は端末ごとの数え上げで、大小に意味が無い）。
 *
 * 写しが無ければ何も言わない —— 初回起動がそれで、誤検出してはいけない。
 */
export async function checkRestoreBeforeImport(
  db: Database.Database,
  location: RowsCopyLocation,
  worker?: SyncWorker
): Promise<RowsRestoreReport> {
  const report: RowsRestoreReport = {
    issues: [],
    restored: false,
    copyMissing: false,
    localLamport: readClockLamport(db),
    copyLastLamport: null,
    copyCursorLimit: 0,
  }
  const filePath = selfCopyPath(location)
  if (!fs.existsSync(filePath)) {
    report.copyMissing = true
    return report
  }
  const handle = await openRemoteDbViaLocalCopy(
    filePath,
    location.tmpDir,
    worker
  )
  if (handle === null) {
    report.issues.push({
      kind: 'copy-unreadable',
      message:
        `NAS 上の自分のコピー ${filePath} が読めない。` +
        `この回は、DB がバックアップから戻されたかどうかを判定できない`,
      detail: { path: filePath },
    })
    return report
  }
  let copyGeneration: number | null
  try {
    report.copyLastLamport = readSnsMetaNumber(
      handle.db,
      SNS_META_KEYS.lastLamport
    )
    copyGeneration = readSnsMetaNumber(handle.db, SNS_META_KEYS.generation)
    report.copyCursorLimit = fullMergeCursor(handle.db)
  } finally {
    handle.cleanup()
  }

  const lamport = report.localLamport
  const copyLastLamport = report.copyLastLamport
  if (
    lamport !== null &&
    copyLastLamport !== null &&
    lamport < copyLastLamport
  ) {
    report.restored = true
    report.issues.push({
      kind: 'lamport-behind-copy',
      message:
        `手元の lamport (${lamport}) が、NAS 上の自分のコピーに記録した値 ` +
        `(${copyLastLamport}) より小さい。` +
        `DB がバックアップから戻されたか、外で書き換えられた可能性がある`,
      detail: { kind: 'lamport', local: lamport, copy: copyLastLamport },
    })
  }
  const generation = readSnsMetaNumber(db, SNS_META_KEYS.generation)
  if (
    generation !== null &&
    copyGeneration !== null &&
    generation < copyGeneration
  ) {
    report.restored = true
    report.issues.push({
      kind: 'generation-behind-copy',
      message:
        `手元の sns.generation (${generation}) が、NAS 上の自分のコピーの値 ` +
        `(${copyGeneration}) より小さい。DB がバックアップから戻された可能性がある`,
      detail: { kind: 'generation', local: generation, copy: copyGeneration },
    })
  }
  return report
}

/** {@link checkCopyOwnership} の結果。 */
interface RowsCopyOwnershipReport {
  /** 自分以外が同じファイル名へ書いている */
  taken: boolean
  /** 写しに載っていた `sns.instanceId`（読めなければ `null`） */
  copyInstanceId: string | null
  /** 自分の `sns.instanceId` */
  instanceId: string
  /** 写しに載っていた `sns.clientLabel`（無ければ `null`） */
  copyLabel: string | null
  /** 自分の `sns.clientLabel`（無ければ `null`） */
  label: string | null
  message?: string
}

/**
 * 写しの取り合いを見る（設計書 §3.10）。**その回に自分が写しを書いたあとだけ**呼ぶこと。
 *
 * `instanceId` は `setupSync` のたびに作り直すので、**前回の自分**が書いた写しの
 * `instanceId` はいまの自分と一致しない。書いた直後に読んで初めて、
 * 「同じ `client-<id>.sqlite` へ別の端末が書いている」ことが言える。
 *
 * 取り合いが起きていたら**同期を止める** —— 2台が同じクライアント id を名乗ると、
 * 互いの写しを上書きし合って、どちらの事実も相手へ届かない。
 */
export async function checkCopyOwnership(
  db: Database.Database,
  location: RowsCopyLocation,
  instanceId?: string,
  worker?: SyncWorker
): Promise<RowsCopyOwnershipReport> {
  const mine =
    instanceId ??
    readSnsMeta(db, SNS_META_KEYS.instanceId) ??
    readClockInstanceId(db) ??
    ''
  const report: RowsCopyOwnershipReport = {
    taken: false,
    copyInstanceId: null,
    instanceId: mine,
    copyLabel: null,
    label: readSnsMeta(db, SNS_META_KEYS.clientLabel),
  }
  const filePath = selfCopyPath(location)
  if (!fs.existsSync(filePath)) return report
  const handle = await openRemoteDbViaLocalCopy(
    filePath,
    location.tmpDir,
    worker
  )
  if (handle === null) return report
  try {
    report.copyInstanceId =
      readSnsMeta(handle.db, SNS_META_KEYS.instanceId) ??
      readClockInstanceId(handle.db)
    report.copyLabel = readSnsMeta(handle.db, SNS_META_KEYS.clientLabel)
  } finally {
    handle.cleanup()
  }
  if (report.copyInstanceId !== null && report.copyInstanceId !== mine) {
    report.taken = true
    report.message =
      `NAS 上の自分のコピー ${filePath} の sns.instanceId が ` +
      `${report.copyInstanceId}${report.copyLabel === null ? '' : `（${report.copyLabel}）`} になっている（自分は ${mine}${report.label === null ? '' : `（${report.label}）`}）。` +
      `同じ clientId を使うクライアントが他にあるので、この回の同期を止めた。` +
      `clientId はクライアントごとに別の値にすること`
  }
  return report
}

/**
 * 写しを書く直前の印（設計書 §3.1・§4.1 の段階2）。
 *
 * `sns.generation` を +1 し、`sns.lastInstance` / `sns.lastLamport` に
 * 「いま写しへ入る値」を書く。**`copyToNas` の前に**呼ぶこと —— 写しの中に
 * この印が入っていないと、次の起動で比べる相手が無い。
 */
export function markBeforeCopy(
  db: Database.Database,
  instanceId?: string
): { generation: number; lamport: number; instanceId: string } {
  const mine =
    instanceId ??
    readSnsMeta(db, SNS_META_KEYS.instanceId) ??
    readClockInstanceId(db) ??
    ''
  const generation = (readSnsMetaNumber(db, SNS_META_KEYS.generation) ?? 0) + 1
  const lamport = readClockLamport(db) ?? 0
  writeSnsMeta(db, SNS_META_KEYS.generation, generation)
  writeSnsMeta(db, SNS_META_KEYS.lastInstance, mine)
  writeSnsMeta(db, SNS_META_KEYS.lastLamport, lamport)
  return { generation, lamport, instanceId: mine }
}

/* ------------------------------------------------------------------ *
 * 小道具
 * ------------------------------------------------------------------ */

/** NAS 上の自分の写しのパス（`copyToNas` が作る名前と同じ形）。 */
export function selfCopyPath(location: RowsCopyLocation): string {
  return path.join(location.nasPath, `client-${location.clientId}.sqlite`)
}

function tableExists(db: Database.Database, name: string): boolean {
  return (
    db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(name) !== undefined
  )
}

function hasTickRow(db: Database.Database, table: string): boolean {
  if (!tableExists(db, '_sns_tick')) return false
  return (
    db.prepare(`SELECT 1 FROM _sns_tick WHERE tableName = ?`).get(table) !==
    undefined
  )
}

/** `_tombstone` に足りない版の列（設計書 §3.1）。表が無ければ空。 */
function missingTombstoneColumns(db: Database.Database): string[] {
  if (!tableExists(db, '_tombstone')) return []
  const existing = new Set(
    (db.pragma(`table_info(_tombstone)`) as { name: string }[]).map(
      (column) => column.name
    )
  )
  return Object.values(VERSION_COLUMNS).filter(
    (column) => !existing.has(column)
  )
}

function countRebuildingRows(db: Database.Database): number {
  if (!tableExists(db, '_sns_rebuilding')) return 0
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM ${escapeIdentifier('_sns_rebuilding')}`)
    .get() as { n: number | bigint }
  return Number(row.n)
}
