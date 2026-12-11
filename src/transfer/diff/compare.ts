import type { PGlite } from '@electric-sql/pglite'
import type { Logger } from '../../logger.ts'
import type { Queryable } from '../counts.ts'
import type { TempInstanceSource } from '../tempInstance.ts'
import type { FingerprintLine } from './fingerprint.ts'
import type { PrimaryKeyColumn } from './rows.ts'
import { z } from 'zod'
import { SidegresError } from '../../errors.ts'
import { withTempInstance } from '../tempInstance.ts'
import { isExcludedTable } from './exclusions.ts'
import { byCodeUnits, fingerprintLines, hashFingerprintLines, userSchemaFilter } from './fingerprint.ts'
import { qualified } from './identifiers.ts'
import { keyExpression, primaryKeyColumn, rowExpression, selectByKeys, selectByPrimaryKey, valuesExpression, withOutputSettings } from './rows.ts'

/** Column name to its text form; `null` for SQL NULL. Values stay Postgres text, JavaScript never formats them. */
export type RowValues = Record<string, string | null>

interface TableRef {
  schema: string
  table: string
  /** Non-generated columns, sorted by name. */
  columns: string[]
}

export interface KeyedRow {
  /** `jsonb_build_array(<pk columns>)::text` */
  key: string
  /** Baseline values of the row. */
  before: RowValues
}

export interface PrimaryKeyTableDelta extends TableRef {
  kind: 'primaryKey'
  primaryKey: PrimaryKeyColumn[]
  /** Keys of rows only in the current database; their values are read from there when rendering. */
  inserted: string[]
  updated: KeyedRow[]
  deleted: KeyedRow[]
}

export interface CountedRow {
  values: RowValues
  count: number
}

/** Tables without a primary key, compared as a multiset of whole rows. */
export interface WholeRowTableDelta extends TableRef {
  kind: 'wholeRow'
  inserted: CountedRow[]
  deleted: CountedRow[]
}

export type TableDelta = PrimaryKeyTableDelta | WholeRowTableDelta

export interface SequenceChange {
  schema: string
  name: string
  /** Current value as text (`bigint` range). */
  lastValue: string
  isCalled: boolean
}

export interface DeltaPlan {
  /** Fingerprint shared by both sides, computed fresh. */
  fingerprint: string
  /** Only tables with changes, sorted by `schema.table`. */
  tables: TableDelta[]
  sequences: SequenceChange[]
}

export interface CompareOptions {
  /** Result of `deltaExclusions()`. */
  excluded: readonly string[]
  logger: Logger
  /** Baseline rows of one table above which a memory warning is logged. */
  largeTableRows?: number
}

const LARGE_TABLE_ROWS = 2_000_000
const FETCH_ROWS = 10_000

const TABLES_SQL = `
SELECT n.nspname AS schema, c.relname AS table,
  coalesce((
    SELECT json_agg(json_build_object(
      'name', a.attname,
      'type', format_type(a.atttypid, a.atttypmod),
      'castable', ty.typcategory NOT IN ('A', 'C', 'P', 'X')
        AND coalesce(nullif(ty.typbasetype, 0), ty.oid) NOT IN ('json'::regtype, 'jsonb'::regtype)
    ) ORDER BY k.ord)
    FROM pg_constraint con, unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
    JOIN pg_type ty ON ty.oid = a.atttypid
    WHERE con.conrelid = c.oid AND con.contype = 'p'
  ), '[]') AS primary_key,
  coalesce((
    SELECT json_agg(a.attname)
    FROM pg_attribute a
    WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
  ), '[]') AS columns
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'r' AND ${userSchemaFilter()}`

const SEQUENCES_SQL = `
SELECT n.nspname AS schema, c.relname AS name, on_.nspname AS owner_schema, oc.relname AS owner_table
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = c.oid
  AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
LEFT JOIN pg_class oc ON oc.oid = d.refobjid
LEFT JOIN pg_namespace on_ ON on_.oid = oc.relnamespace
WHERE c.relkind = 'S' AND ${userSchemaFilter()}`

const tableRow = z.object({
  schema: z.string(),
  table: z.string(),
  primary_key: z.array(primaryKeyColumn),
  columns: z.array(z.string()),
})
const sequenceRow = z.object({
  schema: z.string(),
  name: z.string(),
  owner_schema: z.string().nullable(),
  owner_table: z.string().nullable(),
})
const sequenceValueRow = z.object({
  last_value: z.string(),
  is_called: z.boolean(),
})
const hashRow = z.object({
  k: z.string(),
  h: z.string(),
})
const countRow = z.object({
  r: z.string(),
  n: z.number(),
})
const rowValues = z.record(z.string(), z.string().nullable())
const keyedValuesRow = z.object({
  k: z.string(),
  v: rowValues,
})

function assertIdle(pglite: PGlite) {
  if (pglite.isInTransaction()) {
    throw new SidegresError('INTERNAL_ERROR', 'The database session is inside a transaction; the comparison needs its own')
  }
}

/** Streams a query through a cursor in one read-only transaction with output settings, so a table is never held as one result. */
async function forEachRow(pglite: PGlite, sql: string, onRow: (row: unknown) => void) {
  await withOutputSettings(pglite, async (tx) => {
    await tx.query(`DECLARE sidegres_compare NO SCROLL CURSOR FOR ${sql}`)
    for (;;) {
      const { rows } = await tx.query<unknown>(`FETCH FORWARD ${FETCH_ROWS} FROM sidegres_compare`)
      if (rows.length === 0)
        break
      for (const row of rows)
        onRow(row)
    }
  })
}

function toValues(rows: readonly unknown[]) {
  const result = new Map<string, RowValues>()
  for (const row of rows) {
    const parsed = keyedValuesRow.parse(row)
    result.set(parsed.k, parsed.v)
  }
  return result
}

function requireValues(values: Map<string, RowValues>, key: string, from: string) {
  const found = values.get(key)
  if (found === undefined) {
    throw new SidegresError('INTERNAL_ERROR', `Row ${key} of ${from} vanished during the comparison`)
  }
  return found
}

function largeTableWarning(options: CompareOptions, ref: TableRef) {
  const limit = options.largeTableRows ?? LARGE_TABLE_ROWS
  let warned = false
  return function check(rows: number) {
    if (!warned && rows > limit) {
      warned = true
      options.logger.warn(`Table ${ref.schema}.${ref.table} has more than ${limit} rows; comparing it needs about 100 bytes per row`)
    }
  }
}

async function comparePrimaryKeyTable(baseline: PGlite, current: PGlite, ref: TableRef, primaryKeyColumns: readonly PrimaryKeyColumn[], options: CompareOptions): Promise<PrimaryKeyTableDelta> {
  const from = qualified(ref.schema, ref.table)
  const primaryKey = primaryKeyColumns.map(column => column.name)
  const keyExpr = keyExpression(primaryKey)
  const sql = `SELECT ${keyExpr} AS k, md5(${rowExpression(ref.columns)}) AS h FROM ONLY ${from} t`
  const checkSize = largeTableWarning(options, ref)

  const hashes = new Map<string, string>()
  await forEachRow(baseline, sql, (row) => {
    const { k, h } = hashRow.parse(row)
    hashes.set(k, h)
    checkSize(hashes.size)
  })

  const inserted: string[] = []
  const updatedKeys: string[] = []
  await forEachRow(current, sql, (row) => {
    const { k, h } = hashRow.parse(row)
    const before = hashes.get(k)
    if (before === undefined) {
      inserted.push(k)
      return
    }
    if (before !== h)
      updatedKeys.push(k)
    hashes.delete(k)
  })
  const deletedKeys = [
    ...hashes.keys(),
  ]
  hashes.clear()

  inserted.sort(byCodeUnits)
  updatedKeys.sort(byCodeUnits)
  deletedKeys.sort(byCodeUnits)
  const before = toValues(await withOutputSettings(baseline, tx => selectByPrimaryKey(tx, from, primaryKeyColumns, `${valuesExpression(ref.columns)} AS v`, [
    ...updatedKeys,
    ...deletedKeys,
  ])))
  return {
    kind: 'primaryKey',
    ...ref,
    primaryKey: [...primaryKeyColumns],
    inserted,
    updated: updatedKeys.map(key => ({
      key,
      before: requireValues(before, key, from),
    })),
    deleted: deletedKeys.map(key => ({
      key,
      before: requireValues(before, key, from),
    })),
  }
}

async function compareWholeRowTable(baseline: PGlite, current: PGlite, ref: TableRef, options: CompareOptions): Promise<WholeRowTableDelta> {
  const from = qualified(ref.schema, ref.table)
  const rowExpr = rowExpression(ref.columns)
  const sql = `SELECT ${rowExpr} AS r, count(*)::float8 AS n FROM ONLY ${from} t GROUP BY 1`
  const checkSize = largeTableWarning(options, ref)

  const counts = new Map<string, number>()
  let total = 0
  await forEachRow(baseline, sql, (row) => {
    const { r, n } = countRow.parse(row)
    counts.set(r, n)
    total += n
    checkSize(total)
  })

  const inserted = new Map<string, number>()
  const deleted = new Map<string, number>()
  await forEachRow(current, sql, (row) => {
    const { r, n } = countRow.parse(row)
    const before = counts.get(r) ?? 0
    if (n > before)
      inserted.set(r, n - before)
    else if (n < before)
      deleted.set(r, before - n)
    counts.delete(r)
  })
  for (const [r, n] of counts)
    deleted.set(r, n)
  counts.clear()

  async function withValues(db: PGlite, changes: Map<string, number>) {
    const keys = [
      ...changes.keys(),
    ].sort(byCodeUnits)
    const values = toValues(await withOutputSettings(db, tx => selectByKeys(tx, from, rowExpr, `${valuesExpression(ref.columns)} AS v`, keys)))
    return keys.map(key => ({
      values: requireValues(values, key, from),
      count: changes.get(key) ?? 0,
    }))
  }

  return {
    kind: 'wholeRow',
    ...ref,
    inserted: await withValues(current, inserted),
    deleted: await withValues(baseline, deleted),
  }
}

function hasChanges(delta: TableDelta) {
  return delta.kind === 'primaryKey'
    ? delta.inserted.length + delta.updated.length + delta.deleted.length > 0
    : delta.inserted.length + delta.deleted.length > 0
}

async function listTables(db: Queryable, excluded: readonly string[]) {
  const { rows } = await db.query<unknown>(TABLES_SQL)
  return rows
    .map(row => tableRow.parse(row))
    .filter(row => !isExcludedTable(row.schema, row.table, excluded))
    .sort((a, b) => byCodeUnits(`${a.schema}.${a.table}`, `${b.schema}.${b.table}`))
}

async function readSequences(db: Queryable, excluded: readonly string[]) {
  const { rows } = await db.query<unknown>(SEQUENCES_SQL)
  const result = new Map<string, SequenceChange>()
  for (const row of rows.map(raw => sequenceRow.parse(raw))) {
    if (isExcludedTable(row.schema, row.name, excluded))
      continue
    if (row.owner_schema !== null && row.owner_table !== null && isExcludedTable(row.owner_schema, row.owner_table, excluded))
      continue
    const { rows: values } = await db.query<unknown>(`SELECT last_value::text AS last_value, is_called FROM ${qualified(row.schema, row.name)}`)
    const value = sequenceValueRow.parse(values[0])
    result.set(qualified(row.schema, row.name), {
      schema: row.schema,
      name: row.name,
      lastValue: value.last_value,
      isCalled: value.is_called,
    })
  }
  return result
}

async function compareSequences(baseline: Queryable, current: Queryable, excluded: readonly string[]) {
  const before = await readSequences(baseline, excluded)
  const after = await readSequences(current, excluded)
  return [
    ...after.entries(),
  ]
    .filter(([name, sequence]) => {
      const old = before.get(name)
      return old === undefined || old.lastValue !== sequence.lastValue || old.isCalled !== sequence.isCalled
    })
    .sort(([a], [b]) => byCodeUnits(a, b))
    .map(([, sequence]) => sequence)
}

function lineSet(lines: readonly FingerprintLine[]) {
  return new Set(lines.map(row => row.line))
}

function schemaMismatch(baseline: readonly FingerprintLine[], current: readonly FingerprintLine[]) {
  const baselineSet = lineSet(baseline)
  const currentSet = lineSet(current)
  const onlyInBaseline = baseline.filter(row => !currentSet.has(row.line))
  const onlyInCurrent = current.filter(row => !baselineSet.has(row.line))
  const tables = [
    ...new Set([
      ...onlyInBaseline,
      ...onlyInCurrent,
    ].map(row => row.table)),
  ].sort(byCodeUnits)
  return new SidegresError('SCHEMA_MISMATCH', `The schema differs from the baseline in ${tables.join(', ')}; apply the same migrations to both sides`, {
    details: {
      baseline: hashFingerprintLines(baseline),
      current: hashFingerprintLines(current),
      tables,
      onlyInBaseline: onlyInBaseline.map(row => row.line),
      onlyInCurrent: onlyInCurrent.map(row => row.line),
    },
  })
}

/**
 * Rows inserted, updated and deleted in `current` since `baseline`, one table at a time. Both must be idle. `current` must
 * be held under the transfer lock (`Database.withInstance`) for the whole call and until the plan is rendered: values of
 * inserted rows are read later than the hashes, so a concurrent write would make the plan inconsistent.
 */
export async function compareDatabases(baseline: PGlite, current: PGlite, options: CompareOptions): Promise<DeltaPlan> {
  assertIdle(baseline)
  assertIdle(current)
  const baselineLines = await fingerprintLines(baseline, options.excluded)
  const currentLines = await fingerprintLines(current, options.excluded)
  const fingerprint = hashFingerprintLines(currentLines)
  if (hashFingerprintLines(baselineLines) !== fingerprint) {
    throw schemaMismatch(baselineLines, currentLines)
  }

  const tables: TableDelta[] = []
  for (const row of await listTables(current, options.excluded)) {
    const ref: TableRef = {
      schema: row.schema,
      table: row.table,
      columns: [...row.columns].sort(byCodeUnits),
    }
    const delta = row.primary_key.length > 0
      ? await comparePrimaryKeyTable(baseline, current, ref, row.primary_key, options)
      : await compareWholeRowTable(baseline, current, ref, options)
    if (hasChanges(delta))
      tables.push(delta)
  }
  return {
    fingerprint,
    tables,
    sequences: await compareSequences(baseline, current, options.excluded),
  }
}

/** Opens the baseline as a temporary instance (always closed) and compares it with `current`. */
export async function compareWithBaseline(baseline: TempInstanceSource, current: PGlite, options: CompareOptions): Promise<DeltaPlan> {
  return withTempInstance(baseline, instance => compareDatabases(instance.pglite, current, options))
}
