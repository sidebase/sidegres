import { createHash } from 'node:crypto'

const USER_TABLES_SQL = `SELECT table_schema, table_name, format('%I.%I', table_schema, table_name) AS qualified_name
FROM information_schema.tables
WHERE table_type = 'BASE TABLE'
  AND table_schema NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  AND table_schema NOT LIKE 'pg\\_%'
ORDER BY table_schema COLLATE "C", table_name COLLATE "C"`

export async function tableInventory(pg) {
  const { rows: tables } = await pg.query(USER_TABLES_SQL)
  const digest = createHash('sha256')
  let rowCount = 0n
  for (const { table_schema: schema, table_name: name, qualified_name: qualifiedName } of tables) {
    const { rows } = await pg.query(`SELECT count(*)::text AS count FROM ONLY ${qualifiedName}`)
    const { count } = rows[0]
    rowCount += BigInt(count)
    digest.update(`${JSON.stringify([schema, name, count])}\n`)
  }
  if (rowCount > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('The database row count exceeds the supported range')
  }
  return {
    tableCount: tables.length,
    rowCount: Number(rowCount),
    tableDigest: digest.digest('hex'),
  }
}
