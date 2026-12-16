/**
 * 競合解決の `REPLACE` が消した行（設計書 §3.4.1）。
 *
 * `INSERT OR REPLACE`・`UPDATE OR REPLACE`・`ON CONFLICT REPLACE` の制約は、
 * 新しい行と主キーか `UNIQUE` で衝突する行を消してから書く。SQLite はこの削除で
 * DELETE トリガーを、`PRAGMA recursive_triggers` が ON の接続でしか発火させない。
 * 設定に頼らずに削除を記録するため、書く前に衝突する行を控え、書いたあとに消えていれば削除として記録する。
 *
 * | 部品 | いつ | 何をするか |
 * | --- | --- | --- |
 * | `_sns_before_insert_<表>` | BEFORE INSERT | その表の控えを空にし、新しい行と衝突する行の主キーと時刻列を `_sns_replaced` に控える |
 * | `_sns_before_update_<表>` | BEFORE UPDATE | 同じ。ただし書き換える行そのものは控えない |
 * | 削除のトリガー | BEFORE DELETE | 消す行の控えを消す。設定が ON なら `REPLACE` の削除でも発火するので、控えは残らない |
 * | INSERT と UPDATE のトリガー | AFTER | 控えに残っている行のうち、消えた行を、ビュー `_sns_replaced_<表>` から消す |
 * | `_sns_record_replaced_<表>` | INSTEAD OF DELETE（ビュー） | 削除のトリガーと同じ本体で、削除の版を書く |
 *
 * 書く文が `REPLACE` でないときは、衝突があれば文が失敗するか（ABORT など）、行を書かない（IGNORE）。
 * どちらも AFTER のトリガーは発火しないので、控えは記録されずに残り、次の BEFORE のトリガーが空にする。
 *
 * @module rows/replaced
 * @internal
 */
import Database from 'better-sqlite3'
import { escapeIdentifier, foldIdentifier } from '../setup/sql'

/** 控えの表。表ごとのビューがこれを見せる。 */
export const REPLACED_TABLE = '_sns_replaced'

/** 表ごとのビューの名前。 */
export function replacedViewName(table: string): string {
  return `_sns_replaced_${table}`
}

interface IndexListRow {
  name: string
  unique: number
  partial: number
}

interface IndexColumnRow {
  seqno: number
  cid: number
  name: string | null
  coll: string
  key: number
}

interface TableColumnRow {
  name: string
  hidden: number
}

/** 索引の1つの列（列か式）と、その照合順序。 */
interface IndexTerm {
  /** 表の行で計算する式 */
  stored: string
  /** 新しい行（`NEW`）で計算する式 */
  incoming: string
  collation: string
}

/** 一意の索引1つ。 */
interface UniqueIndex {
  terms: IndexTerm[]
  /** 部分索引の条件を、表の行と新しい行で計算する式（無ければ null） */
  where: { stored: string; incoming: string } | null
}

/* ------------------------------------------------------------------ *
 * CREATE INDEX の文を読む
 * ------------------------------------------------------------------ */

interface Token {
  text: string
  start: number
  end: number
  /** 単語（キーワードか素の識別子） */
  word: boolean
}

/** SQL を字句に分ける。空白と注釈は捨てる。 */
function tokenize(sql: string): Token[] {
  const tokens: Token[] = []
  let at = 0
  while (at < sql.length) {
    const char = sql[at]
    if (/\s/.test(char)) {
      at += 1
      continue
    }
    if (sql.startsWith('--', at)) {
      const end = sql.indexOf('\n', at)
      at = end === -1 ? sql.length : end + 1
      continue
    }
    if (sql.startsWith('/*', at)) {
      const end = sql.indexOf('*/', at + 2)
      at = end === -1 ? sql.length : end + 2
      continue
    }
    const close =
      char === "'" || char === '"' || char === '`'
        ? char
        : char === '['
          ? ']'
          : null
    if (close !== null) {
      let end = at + 1
      for (;;) {
        const found = sql.indexOf(close, end)
        if (found === -1) {
          end = sql.length
          break
        }
        // 文字列と識別子の中では、閉じる記号を2つ重ねると1文字を表す（`[...]` には無い）
        if (close !== ']' && sql[found + 1] === close) {
          end = found + 2
          continue
        }
        end = found + 1
        break
      }
      tokens.push({ text: sql.slice(at, end), start: at, end, word: false })
      at = end
      continue
    }
    if (/[A-Za-z0-9_$\u0080-￿]/.test(char)) {
      let end = at + 1
      while (end < sql.length && /[A-Za-z0-9_$\u0080-￿]/.test(sql[end])) {
        end += 1
      }
      tokens.push({ text: sql.slice(at, end), start: at, end, word: true })
      at = end
      continue
    }
    tokens.push({ text: char, start: at, end: at + 1, word: false })
    at += 1
  }
  return tokens
}

function isWord(token: Token | undefined, word: string): boolean {
  return (
    token !== undefined &&
    token.word &&
    token.text.toUpperCase() === word.toUpperCase()
  )
}

function isPunct(token: Token | undefined, text: string): boolean {
  return token !== undefined && !token.word && token.text === text
}

/** 識別子の字句なら、その名前（引用を外したもの）。そうでなければ null。 */
function identifierName(token: Token): string | null {
  if (token.word) return token.text
  const first = token.text[0]
  if (first === '"' || first === '`') {
    return token.text
      .slice(1, -1)
      .split(first + first)
      .join(first)
  }
  if (first === '[') return token.text.slice(1, -1)
  return null
}

/**
 * `CREATE INDEX` の文から、列の並びの各項と、部分索引の条件を字句の列で取り出す。
 *
 * 項の末尾の `ASC`・`DESC`・`COLLATE <名前>` は落とす。照合順序は `PRAGMA index_xinfo` から別に取る。
 */
function parseCreateIndex(sql: string): {
  terms: Token[][]
  where: Token[] | null
} {
  const tokens = tokenize(sql)
  const on = tokens.findIndex((token) => isWord(token, 'ON'))
  const open = tokens.findIndex((token, at) => at > on && isPunct(token, '('))
  if (on === -1 || open === -1) {
    throw new Error(`索引の文を読めない: ${sql}`)
  }
  const terms: Token[][] = [[]]
  let depth = 0
  let close = -1
  for (let at = open + 1; at < tokens.length; at += 1) {
    const token = tokens[at]
    if (isPunct(token, '(')) depth += 1
    if (isPunct(token, ')')) {
      if (depth === 0) {
        close = at
        break
      }
      depth -= 1
    }
    if (depth === 0 && isPunct(token, ',')) {
      terms.push([])
      continue
    }
    terms[terms.length - 1].push(token)
  }
  if (close === -1) throw new Error(`索引の文を読めない: ${sql}`)
  const trimmed = terms.map((term) => {
    let end = term.length
    if (isWord(term[end - 1], 'ASC') || isWord(term[end - 1], 'DESC')) {
      end -= 1
    }
    if (end >= 2 && isWord(term[end - 2], 'COLLATE')) end -= 2
    const kept = term.slice(0, end)
    if (kept.length === 0) throw new Error(`索引の文を読めない: ${sql}`)
    return kept
  })
  const where = isWord(tokens[close + 1], 'WHERE')
    ? tokens.slice(close + 2)
    : null
  return {
    terms: trimmed,
    where: where === null || where.length === 0 ? null : where,
  }
}

/**
 * 索引の式を、列の参照に行を明示した式へ書き直す。
 *
 * 列の名前の字句を `<prefix>."列"` に置き換える。`表.列` の形なら表の名前を落とす。
 * 関数の名前（後ろに `(` が続く）と `COLLATE` の後ろの名前は列ではないので置き換えない。
 * 置き換えた式は、`ALTER TABLE … RENAME COLUMN` が列の名前を正しく書き換えられる形になる。
 */
function qualify(
  sql: string,
  tokens: Token[],
  columns: readonly string[],
  prefix: string
): string {
  const folded = new Map(columns.map((name) => [foldIdentifier(name), name]))
  const parts: string[] = []
  for (let at = 0; at < tokens.length; at += 1) {
    const token = tokens[at]
    if (at > 0) parts.push(sql.slice(tokens[at - 1].end, token.start))
    const name = identifierName(token)
    const column = name === null ? undefined : folded.get(foldIdentifier(name))
    const isQualifier = isPunct(tokens[at + 1], '.')
    const afterDot = isPunct(tokens[at - 1], '.')
    if (isQualifier && name !== null) {
      // `表.列` の表の名前と `.` は落とす（次の列の字句で行を明示する）
      parts.push('')
      at += 1
      parts.push('')
      const next = tokens[at + 1]
      if (next === undefined) break
      const nextName = identifierName(next)
      const nextColumn =
        nextName === null ? undefined : folded.get(foldIdentifier(nextName))
      at += 1
      parts.push(
        nextColumn === undefined
          ? next.text
          : `${prefix}.${escapeIdentifier(nextColumn)}`
      )
      continue
    }
    if (
      column !== undefined &&
      !afterDot &&
      !isPunct(tokens[at + 1], '(') &&
      !isWord(tokens[at - 1], 'COLLATE')
    ) {
      parts.push(`${prefix}.${escapeIdentifier(column)}`)
      continue
    }
    parts.push(token.text)
  }
  return parts.join('')
}

/* ------------------------------------------------------------------ *
 * 衝突する行を引く SQL
 * ------------------------------------------------------------------ */

/** 表の一意の索引（主キーと `UNIQUE` の制約を含む）。 */
function uniqueIndexes(db: Database.Database, table: string): UniqueIndex[] {
  const quotedTable = escapeIdentifier(table)
  const columns = (db.pragma(`table_xinfo(${quotedTable})`) as TableColumnRow[])
    .filter((column) => column.hidden !== 1)
    .map((column) => column.name)
  const list = db.pragma(`index_list(${quotedTable})`) as IndexListRow[]
  const indexes: UniqueIndex[] = []
  for (const index of list) {
    if (index.unique !== 1) continue
    const keyColumns = (
      db.pragma(
        `index_xinfo(${escapeIdentifier(index.name)})`
      ) as IndexColumnRow[]
    )
      .filter((column) => column.key === 1)
      .sort((a, b) => a.seqno - b.seqno)
    const needsText =
      index.partial === 1 || keyColumns.some((column) => column.cid === -2)
    let sql = ''
    let parsed: { terms: Token[][]; where: Token[] | null } | null = null
    if (needsText) {
      const row = db
        .prepare(
          `SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`
        )
        .get(index.name) as { sql: string | null } | undefined
      if (row?.sql == null) {
        throw new Error(`索引 ${index.name} の文が無い`)
      }
      sql = row.sql
      parsed = parseCreateIndex(sql)
      if (parsed.terms.length !== keyColumns.length) {
        throw new Error(`索引 ${index.name} の列の数が合わない: ${sql}`)
      }
    }
    const both = (tokens: Token[]): { stored: string; incoming: string } => ({
      stored: `(${qualify(sql, tokens, columns, quotedTable)})`,
      incoming: `(${qualify(sql, tokens, columns, 'NEW')})`,
    })
    indexes.push({
      terms: keyColumns.map((column, at) => {
        if (column.cid === -2) {
          const expression = both((parsed as { terms: Token[][] }).terms[at])
          return { ...expression, collation: column.coll }
        }
        if (column.cid === -1) {
          return {
            stored: `${quotedTable}."rowid"`,
            incoming: `NEW."rowid"`,
            collation: column.coll,
          }
        }
        const name = escapeIdentifier(column.name as string)
        return {
          stored: `${quotedTable}.${name}`,
          incoming: `NEW.${name}`,
          collation: column.coll,
        }
      }),
      where: parsed?.where == null ? null : both(parsed.where),
    })
  }
  return indexes
}

/** rowid を持つ表か（`WITHOUT ROWID` でない）。 */
function hasRowid(db: Database.Database, table: string): boolean {
  try {
    db.prepare(`SELECT rowid FROM ${escapeIdentifier(table)} LIMIT 0`).all()
    return true
  } catch {
    return false
  }
}

/**
 * 新しい行（`NEW`）と主キーか `UNIQUE` で衝突する、表の行の主キーを返す `SELECT` 文。
 *
 * 索引ごとに、表の行で計算した索引の式と、新しい行で計算した同じ式を `=` で比べる。
 * 照合順序は索引のものを表の行の側に明示する。NULL を含むと `=` は真にならないので、
 * `UNIQUE` が NULL を重複とみなさないことと合う。部分索引では、両方の行が条件を満たすときだけ衝突とする。
 *
 * 列の参照はすべて `<表>."列"` か `NEW."列"` の形にする。`ALTER TABLE … RENAME COLUMN` は
 * トリガーの中のこの形の参照を書き換えるので、列の名前を変えてもトリガーは壊れない。
 *
 * rowid を持つ表では rowid の衝突も見る。`NEW.rowid` は rowid を指定しない INSERT の
 * BEFORE では -1 なので、余分な行を控えることはあるが、その行は消えないので記録されない。
 *
 * @param exclude 控えない行の主キー（UPDATE で書き換える行そのもの）。無ければ null
 */
export function conflictingKeysSql(
  db: Database.Database,
  table: string,
  primaryKey: string,
  exclude: string | null
): string {
  const quotedTable = escapeIdentifier(table)
  const pk = `${quotedTable}.${escapeIdentifier(primaryKey)}`
  const selects: string[] = []
  for (const index of uniqueIndexes(db, table)) {
    const stored = index.terms.map(
      (term) => `${term.stored} COLLATE ${escapeIdentifier(term.collation)}`
    )
    const incoming = index.terms.map((term) => term.incoming)
    const conditions =
      stored.length === 1
        ? [`${stored[0]} = ${incoming[0]}`]
        : [`(${stored.join(', ')}) = (${incoming.join(', ')})`]
    if (index.where !== null) {
      conditions.push(index.where.stored, index.where.incoming)
    }
    selects.push(
      `SELECT ${pk} FROM ${quotedTable} WHERE ${conditions.join(' AND ')}`
    )
  }
  if (hasRowid(db, table)) {
    selects.push(
      `SELECT ${pk} FROM ${quotedTable} WHERE ${quotedTable}."rowid" = NEW."rowid"`
    )
  }
  const kept =
    exclude === null
      ? selects
      : selects.map((select) => `${select} AND ${pk} IS NOT ${exclude}`)
  return kept.join('\n         UNION ')
}
