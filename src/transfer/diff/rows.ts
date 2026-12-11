import type { PGlite, Transaction } from '@electric-sql/pglite'
import type { Queryable } from '../counts.ts'
import { z } from 'zod'
import { quoteIdent } from './identifiers.ts'

/** Fixed output settings for every value read by compare and writer; the delta file repeats them after `BEGIN`. */
export const OUTPUT_SETTINGS: readonly string[] = [
  `SET LOCAL datestyle = 'ISO, YMD'`,
  `SET LOCAL intervalstyle = 'postgres'`,
  `SET LOCAL extra_float_digits = 1`,
]

export const KEY_BATCH = 1_000

export const primaryKeyColumn = z.object({
  name: z.string(),
  type: z.string(),
  /** Its text form, as `jsonb ->>` returns it, casts back to the type. */
  castable: z.boolean(),
})
export type PrimaryKeyColumn = z.infer<typeof primaryKeyColumn>

const sqlState = z.object({
  code: z.string(),
})

/** SQLSTATE class 22 (data exception) or 42804 (datatype mismatch). */
function isCastError(error: unknown) {
  const parsed = sqlState.safeParse(error)
  return parsed.success && (parsed.data.code.startsWith('22') || parsed.data.code === '42804')
}

const keyedRow = z.looseObject({
  k: z.string(),
})

/** Read-only transaction with `OUTPUT_SETTINGS`. */
export async function withOutputSettings<T>(pglite: PGlite, fn: (tx: Transaction) => Promise<T>): Promise<T> {
  return pglite.transaction(async (tx) => {
    await tx.exec(`SET TRANSACTION READ ONLY; ${OUTPUT_SETTINGS.join('; ')};`)
    return fn(tx)
  })
}

export function columnList(columns: readonly string[]) {
  return columns.map(column => `t.${quoteIdent(column)}`).join(', ')
}

export function keyExpression(primaryKey: readonly string[]) {
  return `jsonb_build_array(${columnList(primaryKey)})::text`
}

/** Explicit columns in name order: equal fingerprints allow a different physical column order. */
export function rowExpression(columns: readonly string[]) {
  return `ROW(${columnList(columns)})::text`
}

function textLiteral(text: string) {
  return `'${text.replaceAll('\'', '\'\'')}'`
}

/** JSON object column name → `expression(t."column")`, built by Postgres. */
export function columnObject(columns: readonly string[], expression: (column: string) => string) {
  const names = columns.map(textLiteral).join(', ')
  const values = columns.map(column => expression(`t.${quoteIdent(column)}`)).join(', ')
  return `json_object(ARRAY[${names}]::text[], ARRAY[${values}]::text[])`
}

/** Column name → text form. */
export function valuesExpression(columns: readonly string[]) {
  return columnObject(columns, column => `${column}::text`)
}

/** Column name → `format('%L')` literal. */
export function literalsExpression(columns: readonly string[]) {
  return columnObject(columns, column => `format('%L', ${column})`)
}

/** Rows whose `keyExpr` is in `keys` (full scan), each with `k` and the `select` list. */
export async function selectByKeys(db: Queryable, from: string, keyExpr: string, select: string, keys: readonly string[]) {
  const result: Array<z.infer<typeof keyedRow>> = []
  for (let start = 0; start < keys.length; start += KEY_BATCH) {
    const { rows } = await db.query<unknown>(
      `SELECT * FROM (SELECT ${keyExpr} AS k, ${select} FROM ONLY ${from} t) s WHERE k = ANY($1::text[])`,
      [
        keys.slice(start, start + KEY_BATCH),
      ],
    )
    for (const row of rows)
      result.push(keyedRow.parse(row))
  }
  return result
}

/**
 * Rows by primary key key text, joined on the key columns so the index is used. Key types whose text form does not cast
 * back (arrays, composites, json), and keys the join misses or fails on, fall back to `selectByKeys`. Runs inside a
 * transaction (savepoint per batch).
 */
export async function selectByPrimaryKey(db: Queryable, from: string, primaryKey: readonly PrimaryKeyColumn[], select: string, keys: readonly string[]) {
  const keyExpr = keyExpression(primaryKey.map(column => column.name))
  if (!primaryKey.every(column => column.castable))
    return selectByKeys(db, from, keyExpr, select, keys)
  const join = primaryKey
    .map((column, position) => `t.${quoteIdent(column.name)} = (keys.k::jsonb ->> ${position})::${column.type}`)
    .join(' AND ')
  const result: Array<z.infer<typeof keyedRow>> = []
  const found = new Set<string>()
  for (let start = 0; start < keys.length; start += KEY_BATCH) {
    let rows: unknown[] = []
    await db.query('SAVEPOINT sidegres_key_join')
    try {
      rows = (await db.query<unknown>(
        `SELECT ${keyExpr} AS k, ${select} FROM unnest($1::text[]) AS keys(k) JOIN ONLY ${from} t ON ${join}`,
        [
          keys.slice(start, start + KEY_BATCH),
        ],
      )).rows
      await db.query('RELEASE SAVEPOINT sidegres_key_join')
    }
    catch (error) {
      await db.query('ROLLBACK TO SAVEPOINT sidegres_key_join')
      await db.query('RELEASE SAVEPOINT sidegres_key_join')
      // A key that does not cast back stays missing and goes through the scan below; other errors are real.
      if (!isCastError(error))
        throw error
    }
    for (const row of rows) {
      const parsed = keyedRow.parse(row)
      result.push(parsed)
      found.add(parsed.k)
    }
  }
  const missing = keys.filter(key => !found.has(key))
  if (missing.length > 0)
    result.push(...await selectByKeys(db, from, keyExpr, select, missing))
  return result
}
