import type { Queryable } from '../counts.ts'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { deltaExclusions, isExcludedTable } from './exclusions.ts'

/** SQL condition: `alias` (a `pg_namespace` row) is a user schema. */
export function userSchemaFilter(alias = 'n') {
  return `${alias}.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') AND ${alias}.nspname NOT LIKE 'pg\\_%'`
}

/** Columns and primary keys of all user tables, one line each. */
const FINGERPRINT_SQL = `
SELECT 'column' AS kind, n.nspname AS schema, c.relname AS table,
  format('%s.%s.%s:%s:%s:%s', n.nspname, c.relname, a.attname, format_type(a.atttypid, a.atttypmod),
    CASE WHEN a.attnotnull THEN 'not null' ELSE 'null' END, coalesce(pg_get_expr(d.adbin, d.adrelid), '')) AS line
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
WHERE c.relkind IN ('r', 'p') AND ${userSchemaFilter()}
UNION ALL
SELECT 'pk', n.nspname, c.relname,
  format('%s.%s:pk(%s)', n.nspname, c.relname, (
    SELECT string_agg(a.attname, ',' ORDER BY k.ord)
    FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
  ))
FROM pg_constraint con
JOIN pg_class c ON c.oid = con.conrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE con.contype = 'p' AND c.relkind IN ('r', 'p') AND ${userSchemaFilter()}`

const lineRow = z.object({
  kind: z.enum(['column', 'pk']),
  schema: z.string(),
  table: z.string(),
  line: z.string(),
})

export function byCodeUnits(a: string, b: string) {
  return a < b
    ? -1
    : a > b
      ? 1
      : 0
}

export interface FingerprintLine {
  kind: 'column' | 'pk'
  /** `schema.table`, unquoted. */
  table: string
  line: string
}

/** Fingerprint lines of user tables without excluded tables: column lines, then primary key lines, each sorted. */
export async function fingerprintLines(db: Queryable, excluded: readonly string[] = deltaExclusions()): Promise<FingerprintLine[]> {
  const { rows } = await db.query<unknown>(FINGERPRINT_SQL)
  const included = rows
    .map(row => lineRow.parse(row))
    .filter(row => !isExcludedTable(row.schema, row.table, excluded))
    .map(row => ({ kind: row.kind, table: `${row.schema}.${row.table}`, line: row.line }))
  const byLine = (a: FingerprintLine, b: FingerprintLine) => byCodeUnits(a.line, b.line)
  return [
    ...included.filter(row => row.kind === 'column').sort(byLine),
    ...included.filter(row => row.kind === 'pk').sort(byLine),
  ]
}

export function hashFingerprintLines(lines: readonly FingerprintLine[]) {
  return `sha256:${createHash('sha256').update(lines.map(row => row.line).join('\n')).digest('hex')}`
}

/**
 * `sha256:<hex>` over the sorted, newline-joined `schema.table.column:type:nullable:default` lines of user tables, followed
 * by the sorted `schema.table:pk(cols)` lines, without excluded tables. Equal fingerprints can exchange data-only deltas.
 */
export async function schemaFingerprint(db: Queryable, excluded: readonly string[] = deltaExclusions()) {
  return hashFingerprintLines(await fingerprintLines(db, excluded))
}
