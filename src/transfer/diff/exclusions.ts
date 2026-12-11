/** `table` matches that table in any schema, `schema.table` one table, `schema.*` a whole schema. */
export const DEFAULT_EXCLUDED_TABLES: readonly string[] = ['_prisma_migrations', 'prisma_contract.*']

/** The one exclusion list for fingerprints and deltas: the defaults plus `delta.excludeTables`. */
export function deltaExclusions(extra: readonly string[] = []): readonly string[] {
  return [
    ...DEFAULT_EXCLUDED_TABLES,
    ...extra,
  ]
}

export function isExcludedTable(schema: string, table: string, excluded: readonly string[]) {
  return excluded.some(entry => entry === table || entry === `${schema}.${table}` || entry === `${schema}.*`)
}
