import type { PGlite } from '@electric-sql/pglite'
import type { PGliteInstance } from './createPGlite.ts'
import { z } from 'zod'
import { SidegresError } from '../errors.ts'

export const EXTENSION_POLICY_SETTING = 'sidegres.auto_create_extension'

export const EXTENSION_POLICY_SCHEMA = 'sidegres_extension_policy'
export const EXTENSION_POLICY_FUNCTION_NAME = 'restore_pg_trgm'
export const EXTENSION_POLICY_MARKER = 'Sidegres pg_trgm auto-create policy v1'
const POLICY_SCHEMA = EXTENSION_POLICY_SCHEMA
const POLICY_FUNCTION = `${POLICY_SCHEMA}.${EXTENSION_POLICY_FUNCTION_NAME}`
export const EXTENSION_POLICY_TRIGGER_NAME = 'sidegres_restore_pg_trgm'
const POLICY_TRIGGER = EXTENSION_POLICY_TRIGGER_NAME
const POLICY_MARKER = EXTENSION_POLICY_MARKER
const CREATE_TRGM = 'CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public'
const POLICY_OBJECT_NAMES = {
  schema: POLICY_SCHEMA,
  function: `${POLICY_FUNCTION}()`,
  trigger: POLICY_TRIGGER,
}

const FUNCTION_BODY = `
BEGIN
  IF pg_catalog.current_setting('${EXTENSION_POLICY_SETTING}', true) IS DISTINCT FROM 'on' THEN
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_event_trigger_ddl_commands()
    WHERE classid = 'pg_catalog.pg_namespace'::pg_catalog.regclass
      AND objid = pg_catalog.to_regnamespace('public')
  ) THEN
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_extension
      WHERE extname = 'pg_trgm' AND extnamespace <> pg_catalog.to_regnamespace('public')
    ) THEN
      RAISE EXCEPTION 'Sidegres auto-create requires pg_trgm to be in public';
    END IF;
    ${CREATE_TRGM};
  END IF;
END;
`

const POLICY_OBJECTS = `
SELECT
  'schema' AS kind,
  pg_catalog.obj_description(oid, 'pg_namespace') IS NOT DISTINCT FROM $1 AS owned,
  true AS compatible
FROM pg_catalog.pg_namespace
WHERE nspname = '${POLICY_SCHEMA}'
UNION ALL
SELECT
  'function',
  pg_catalog.obj_description(p.oid, 'pg_proc') IS NOT DISTINCT FROM $1,
  p.prosrc = $2 AND p.prokind = 'f' AND p.provolatile = 'v' AND NOT p.prosecdef AND NOT p.proisstrict
    AND p.prorettype = 'pg_catalog.event_trigger'::pg_catalog.regtype
    AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=pg_catalog']::text[]
    AND l.lanname = 'plpgsql'
FROM pg_catalog.pg_proc AS p
JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
JOIN pg_catalog.pg_language AS l ON l.oid = p.prolang
WHERE n.nspname = '${POLICY_SCHEMA}' AND p.proname = 'restore_pg_trgm' AND p.pronargs = 0
UNION ALL
SELECT
  'trigger',
  pg_catalog.obj_description(oid, 'pg_event_trigger') IS NOT DISTINCT FROM $1,
  evtevent = 'ddl_command_end' AND evtenabled = 'O' AND evttags IS NOT DISTINCT FROM ARRAY['CREATE SCHEMA']::text[]
    AND evtfoid IS NOT DISTINCT FROM pg_catalog.to_regprocedure('${POLICY_FUNCTION}()')::oid
FROM pg_catalog.pg_event_trigger
WHERE evtname = '${POLICY_TRIGGER}'
`

const policyObjectRow = z.object({
  kind: z.enum(['schema', 'function', 'trigger']),
  owned: z.boolean(),
  compatible: z.boolean(),
})

async function policyObjects(db: Pick<PGlite, 'query'>) {
  const { rows } = await db.query<unknown>(POLICY_OBJECTS, [POLICY_MARKER, FUNCTION_BODY])
  return rows.map(row => policyObjectRow.parse(row))
}

export async function hasManagedExtensionPolicy(pglite: PGlite): Promise<boolean> {
  return (await policyObjects(pglite)).some(object => object.owned)
}

function setupError(error: unknown): SidegresError {
  if (error instanceof SidegresError) {
    return error
  }
  const reason = error instanceof Error
    ? error.message
    : String(error)
  return new SidegresError('EXTENSION_SETUP_FAILED', `Could not configure pg_trgm auto-create: ${reason}`, { cause: error })
}

export async function removeManagedExtensionPolicy(pglite: PGlite): Promise<void> {
  try {
    await pglite.transaction(async (tx) => {
      const owned = new Set((await policyObjects(tx)).filter(object => object.owned).map(object => object.kind))
      if (owned.size === 0) {
        return
      }
      await tx.exec('SET LOCAL synchronous_commit TO on')
      if (owned.has('trigger')) {
        await tx.exec(`DROP EVENT TRIGGER ${POLICY_TRIGGER}`)
      }
      if (owned.has('function')) {
        await tx.exec(`DROP FUNCTION ${POLICY_FUNCTION}() RESTRICT`)
      }
      if (owned.has('schema')) {
        await tx.exec(`
          DO $sidegres$
          BEGIN
            DROP SCHEMA ${POLICY_SCHEMA} RESTRICT;
          EXCEPTION WHEN dependent_objects_still_exist THEN
            COMMENT ON SCHEMA ${POLICY_SCHEMA} IS NULL;
          END;
          $sidegres$;
        `)
      }
    })
  }
  catch (error) {
    throw setupError(error)
  }
}

export async function reconcileAutoCreateExtension(instance: PGliteInstance, enabled: boolean): Promise<void> {
  const { pglite } = instance
  if (!enabled) {
    await removeManagedExtensionPolicy(pglite)
    return
  }
  try {
    await pglite.transaction(async (tx) => {
      const existing = await policyObjects(tx)
      for (const { kind, owned, compatible } of existing) {
        if (!owned || !compatible) {
          throw new SidegresError('EXTENSION_SETUP_FAILED', `pg_trgm auto-create conflicts with the existing policy ${kind} ${POLICY_OBJECT_NAMES[kind]}. Start without auto-create or remove the conflicting policy object.`)
        }
      }
      const { rows } = await tx.query<{ extension_schema: string | null, has_public: boolean }>(`
        SELECT (
          SELECT n.nspname FROM pg_catalog.pg_extension AS e
          JOIN pg_catalog.pg_namespace AS n ON n.oid = e.extnamespace WHERE e.extname = 'pg_trgm'
        ) AS extension_schema, pg_catalog.to_regnamespace('public') IS NOT NULL AS has_public
      `)
      const state = rows[0]
      if (state?.extension_schema != null && state.extension_schema !== 'public') {
        throw new SidegresError('EXTENSION_SETUP_FAILED', `pg_trgm is installed in schema "${state.extension_schema}". Auto-create requires it in public.`)
      }
      if (existing.length === 3 && (!state?.has_public || state.extension_schema === 'public')) {
        return
      }

      await tx.exec('SET LOCAL synchronous_commit TO on')
      const found = new Set(existing.map(object => object.kind))
      if (!found.has('schema')) {
        await tx.exec(`
          CREATE SCHEMA ${POLICY_SCHEMA};
          COMMENT ON SCHEMA ${POLICY_SCHEMA} IS '${POLICY_MARKER}';
        `)
      }
      if (!found.has('function')) {
        await tx.exec(`
          CREATE FUNCTION ${POLICY_FUNCTION}() RETURNS event_trigger LANGUAGE plpgsql
          SET search_path TO pg_catalog AS $sidegres$${FUNCTION_BODY}$sidegres$;
          COMMENT ON FUNCTION ${POLICY_FUNCTION}() IS '${POLICY_MARKER}';
        `)
      }
      if (!found.has('trigger')) {
        await tx.exec(`
          CREATE EVENT TRIGGER ${POLICY_TRIGGER} ON ddl_command_end WHEN TAG IN ('CREATE SCHEMA')
          EXECUTE FUNCTION ${POLICY_FUNCTION}();
          COMMENT ON EVENT TRIGGER ${POLICY_TRIGGER} IS '${POLICY_MARKER}';
        `)
      }
      if (state?.has_public && state.extension_schema === null) {
        await tx.exec(CREATE_TRGM)
      }
    })
  }
  catch (error) {
    throw setupError(error)
  }
}
