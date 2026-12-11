import type { Extension } from '@electric-sql/pglite'
import { SidegresError } from '../errors.ts'

export interface ExtensionEntry {
  module: string
  export: string
}

/** The contrib modules shipped inside `@electric-sql/pglite` 0.5.17. */
const CONTRIB_NAMES = [
  'amcheck',
  'auto_explain',
  'bloom',
  'btree_gin',
  'btree_gist',
  'citext',
  'cube',
  'dict_int',
  'dict_xsyn',
  'earthdistance',
  'file_fdw',
  'fuzzystrmatch',
  'hstore',
  'intarray',
  'isn',
  'lo',
  'ltree',
  'moddatetime',
  'pageinspect',
  'pg_buffercache',
  'pg_freespacemap',
  'pg_stat_statements',
  'pg_surgery',
  'pg_trgm',
  'pg_visibility',
  'pg_walinspect',
  'pgcrypto',
  'seg',
  'tablefunc',
  'tcn',
  'tsm_system_rows',
  'tsm_system_time',
  'unaccent',
  'uuid_ossp',
] as const

export const EXTENSION_REGISTRY: ReadonlyMap<string, ExtensionEntry> = new Map(
  CONTRIB_NAMES.map(name => [
    name,
    { module: `@electric-sql/pglite/contrib/${name}`, export: name },
  ]),
)

export function extensionNames() {
  return [
    ...EXTENSION_REGISTRY.keys(),
  ]
}

function isExtension(value: unknown): value is Extension {
  return typeof value === 'object'
    && value !== null
    && 'name' in value
    && typeof value.name === 'string'
    && 'setup' in value
    && typeof value.setup === 'function'
}

export function assertKnownExtensions(names: readonly string[]) {
  const unknown = names.filter(name => !EXTENSION_REGISTRY.has(name))
  if (unknown.length > 0) {
    throw new SidegresError(
      'EXTENSION_UNKNOWN',
      `Unknown extension ${unknown.join(', ')}. Valid names: ${extensionNames().join(', ')}`,
      {
        details: {
          unknown,
          valid: extensionNames(),
        },
      },
    )
  }
}

/** Loads extensions by registry name, keyed by name as PGlite expects. */
export async function loadExtensions(names: readonly string[]): Promise<Record<string, Extension>> {
  assertKnownExtensions(names)
  const loaded: Record<string, Extension> = {}
  for (const name of names) {
    const entry = EXTENSION_REGISTRY.get(name)
    if (!entry)
      continue
    const module: unknown = await import(entry.module)
    const value = typeof module === 'object' && module !== null && entry.export in module
      ? Reflect.get(module, entry.export)
      : undefined
    if (!isExtension(value))
      throw new SidegresError('EXTENSION_UNKNOWN', `${entry.module} has no extension export ${entry.export}`)
    loaded[name] = value
  }
  return loaded
}
