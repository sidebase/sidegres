import type { PGlite } from '@electric-sql/pglite'
import type { OperationContext } from './TransferService.ts'
import { z } from 'zod'
import { EXTENSION_POLICY_FUNCTION_NAME, EXTENSION_POLICY_MARKER, EXTENSION_POLICY_SCHEMA, EXTENSION_POLICY_TRIGGER_NAME } from '../database/autoCreateExtension.ts'

export interface Queryable {
  query: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>
}

const USER_TABLES_SQL = `SELECT format('%I.%I', table_schema, table_name) AS name
FROM information_schema.tables
WHERE table_type = 'BASE TABLE'
  AND table_schema NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  AND table_schema NOT LIKE 'pg\\_%'
ORDER BY table_schema, table_name`

const NAMESPACED_CATALOGS = [
  ['pg_collation', 'collnamespace'],
  ['pg_operator', 'oprnamespace'],
  ['pg_opclass', 'opcnamespace'],
  ['pg_opfamily', 'opfnamespace'],
  ['pg_ts_config', 'cfgnamespace'],
  ['pg_ts_dict', 'dictnamespace'],
  ['pg_ts_parser', 'prsnamespace'],
  ['pg_ts_template', 'tmplnamespace'],
  ['pg_conversion', 'connamespace'],
  ['pg_statistic_ext', 'stxnamespace'],
] as const
const DATABASE_CATALOGS = [
  'pg_foreign_data_wrapper',
  'pg_foreign_server',
  'pg_publication',
  'pg_largeobject_metadata',
] as const

function notMember(catalog: string, alias: string) {
  return `NOT EXISTS (SELECT 1 FROM members AS m WHERE m.classid = 'pg_catalog.${catalog}'::pg_catalog.regclass AND m.objid = ${alias}.oid)`
}

// Every user-created object a replacement would lose (roles, databases, default privileges, database/role settings, casts and public schema grants too: the replacement is a fresh cluster); extension members, empty public and Sidegres' marked policy objects do not count.
const USER_OBJECTS_SQL = `WITH user_ns AS (
  SELECT oid, nspname FROM pg_catalog.pg_namespace
  WHERE nspname <> 'information_schema' AND nspname NOT LIKE 'pg\\_%'
), members AS (
  SELECT classid, objid FROM pg_catalog.pg_depend WHERE deptype = 'e'
)
SELECT EXISTS (
  SELECT 1 FROM user_ns AS n
  WHERE n.nspname <> 'public'
    AND NOT (n.nspname = '${EXTENSION_POLICY_SCHEMA}' AND pg_catalog.obj_description(n.oid, 'pg_namespace') IS NOT DISTINCT FROM $1)
    AND ${notMember('pg_namespace', 'n')}
  UNION ALL
  SELECT 1 FROM pg_catalog.pg_class AS c
  WHERE c.relnamespace IN (SELECT oid FROM user_ns) AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f', 'c')
    AND ${notMember('pg_class', 'c')}
  UNION ALL
  SELECT 1 FROM pg_catalog.pg_proc AS p
  WHERE p.pronamespace IN (SELECT oid FROM user_ns)
    AND NOT (p.pronamespace = pg_catalog.to_regnamespace('${EXTENSION_POLICY_SCHEMA}')::oid
      AND p.proname = '${EXTENSION_POLICY_FUNCTION_NAME}' AND p.pronargs = 0
      AND pg_catalog.obj_description(p.oid, 'pg_proc') IS NOT DISTINCT FROM $1)
    AND ${notMember('pg_proc', 'p')}
  UNION ALL
  SELECT 1 FROM pg_catalog.pg_type AS t
  WHERE t.typnamespace IN (SELECT oid FROM user_ns) AND t.typrelid = 0 AND t.typcategory <> 'A'
    AND ${notMember('pg_type', 't')}
${NAMESPACED_CATALOGS.map(([catalog, column]) => `  UNION ALL
  SELECT 1 FROM pg_catalog.${catalog} AS o
  WHERE o.${column} IN (SELECT oid FROM user_ns) AND ${notMember(catalog, 'o')}
`).join('')}  UNION ALL
  SELECT 1 FROM pg_catalog.pg_event_trigger AS e
  WHERE NOT (e.evtname = '${EXTENSION_POLICY_TRIGGER_NAME}' AND pg_catalog.obj_description(e.oid, 'pg_event_trigger') IS NOT DISTINCT FROM $1)
    AND ${notMember('pg_event_trigger', 'e')}
${DATABASE_CATALOGS.map(catalog => `  UNION ALL
  SELECT 1 FROM pg_catalog.${catalog} AS o WHERE ${notMember(catalog, 'o')}
`).join('')}  UNION ALL
  SELECT 1 FROM pg_catalog.pg_roles AS r WHERE r.oid >= 16384
  UNION ALL
  SELECT 1 FROM pg_catalog.pg_database AS d WHERE d.oid >= 16384
  UNION ALL
  SELECT 1 FROM pg_catalog.pg_default_acl
  UNION ALL
  SELECT 1 FROM pg_catalog.pg_db_role_setting
  UNION ALL
  SELECT 1 FROM pg_catalog.pg_database AS d WHERE d.datname = pg_catalog.current_database() AND d.datacl IS NOT NULL
  UNION ALL
  SELECT 1 FROM pg_catalog.pg_cast AS k WHERE k.oid >= 16384 AND ${notMember('pg_cast', 'k')}
  UNION ALL
  SELECT 1 FROM pg_catalog.pg_namespace AS n
  WHERE n.nspname = 'public'
    AND (n.nspowner <> 'pg_database_owner'::pg_catalog.regrole
      OR n.nspacl::text IS DISTINCT FROM '{pg_database_owner=UC/pg_database_owner,=U/pg_database_owner}')
) AS present`

const presentRow = z.object({
  present: z.boolean(),
})

const nameRow = z.object({
  name: z.string(),
})
const countRow = z.object({
  count: z.number(),
})

/** Quoted `schema.table` names of all base tables in user schemas. */
export async function listUserTables(db: Queryable) {
  const { rows } = await db.query<unknown>(USER_TABLES_SQL)
  return rows.map(row => nameRow.parse(row).name)
}

export async function countTables(db: Queryable) {
  return (await listUserTables(db)).length
}

/** Whether the database holds anything a replacement would lose (any user-created schema object, database-level object or role). */
export async function hasUserObjects(db: Queryable) {
  const { rows } = await db.query<unknown>(USER_OBJECTS_SQL, [EXTENSION_POLICY_MARKER])
  return presentRow.parse(rows[0]).present
}

export async function countRows(db: Queryable) {
  let total = 0
  for (const table of await listUserTables(db)) {
    const { rows } = await db.query<unknown>(`SELECT count(*)::float8 AS count FROM ONLY ${table}`)
    total += countRow.parse(rows[0]).count
  }
  return total
}

export async function verifyImportCounts(db: PGlite, context: OperationContext) {
  context.progress('verify')
  context.checkAborted()
  // Run deferred constraint triggers before counting their writes.
  await db.exec('SET CONSTRAINTS ALL IMMEDIATE')
  return { tableCount: await countTables(db), rowCount: await countRows(db) }
}
