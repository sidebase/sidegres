import type { Logger } from '../logger.ts'
import { PGlite } from '@electric-sql/pglite'
import { MAIN_DATABASE_NAME, MEMORY_DATA_DIR } from '../defaults.ts'
import { EngineDisposalError } from '../errors.ts'
import { EXTENSION_POLICY_SETTING } from './autoCreateExtension.ts'
import { lowDiskSpace } from './diskSpace.ts'
import { loadExtensions } from './extensions.ts'

export interface CreatePGliteOptions {
  /** `undefined` or `memory://` = in-memory. */
  dataDir?: string
  extensions?: readonly string[]
  /** Arms the extension hook for this instance. Call reconcileAutoCreateExtension before serving it. */
  autoCreateExtension?: boolean
  /** Defaults on for disk: WAL reaches the OS before the ack (no fsync). `false` lets the background task write pending WAL once per second. */
  synchronousCommit?: boolean
  /** Data directory archive (`dumpDataDir` output) to start from; the target directory must be new or empty. */
  loadDataDir?: Blob
  /** Default: `MEMORY_TEMP_FILE_LIMIT` in memory, `DISK_TEMP_FILE_LIMIT` on disk. */
  tempFileLimit?: string
  /** Gets start-up warnings; none are logged without it. */
  logger?: Pick<Logger, 'warn'>
}

export interface PGliteInstance {
  pglite: PGlite
  /** Undoes session settings of a connection: all connections share one PGlite session. */
  sessionResetSql: string
  synchronousCommit: boolean
}

/**
 * The PGlite methods the server itself needs. Lets a caller inject another PGlite version (e.g. an old one during
 * `upgrade`); transfers need the full current `PGlite` and are unavailable with such an engine.
 */
export interface PGliteLike {
  readonly closed: boolean
  query: <T>(sql: string) => Promise<{ rows: T[] }>
  exec: (sql: string) => Promise<unknown>
  execProtocolRaw: (message: Uint8Array, options?: { syncToFs?: boolean }) => Promise<Uint8Array>
  close: () => Promise<void>
}

/** An engine from `CreateServerOptions.pglite`: no WAL flush, no transfers. */
export interface InjectedInstance {
  injected: true
  pglite: PGliteLike
  sessionResetSql: string
  synchronousCommit: boolean
}

const DEFAULT_SEARCH_PATH = '"$user", public'

/** `dataDir`: the engine's disk data directory, named in the error when its disk is full. */
export async function disposeEngine(pglite: PGliteLike, during?: unknown, dataDir?: string) {
  if (!pglite.closed) {
    try {
      await pglite.close()
    }
    catch (error) {
      throw new EngineDisposalError(error, during, dataDir === undefined
        ? null
        : lowDiskSpace(dataDir))
    }
  }
}

interface EngineSetup {
  readiness?: Promise<unknown>
  dataDir?: string
  logger?: Pick<Logger, 'warn'>
}

async function initializeEngine(pglite: PGliteLike, synchronousCommit: boolean, setup: EngineSetup = {}) {
  const { readiness, dataDir, logger } = setup
  try {
    await readiness
    await preloadSnowball(pglite, logger)
    await disableBrokenConversions(pglite, logger)
    return await sessionReset(pglite, synchronousCommit)
  }
  catch (error) {
    await disposeEngine(pglite, error, dataDir)
    throw error
  }
}

/** Loaded up front (about 1 ms): a failed library load (CREATE SUBSCRIPTION, refused on the wire) breaks every later one. Optional. */
async function preloadSnowball(pglite: PGliteLike, logger?: Pick<Logger, 'warn'>) {
  try {
    await pglite.exec(`LOAD 'dict_snowball'`)
  }
  catch (error) {
    logger?.warn(`Could not preload the snowball text search dictionaries: ${error instanceof Error
      ? error.message
      : String(error)}`)
  }
}

/**
 * Every default encoding conversion but LATIN1 to UTF8 loads a library that calls functions PGlite's main module does not
 * export: the call stops (or hangs) the engine. Without a default conversion Postgres fails `convert_to`, `COPY …
 * ENCODING` and the like with an ordinary error (42883), whatever path reaches them (dynamic SQL, function aliases).
 * Idempotent: on a database that has it already, nothing is written.
 */
export const DISABLE_BROKEN_CONVERSIONS_SQL = `UPDATE pg_catalog.pg_conversion SET condefault = false WHERE condefault AND NOT (pg_catalog.pg_encoding_to_char(conforencoding) = 'LATIN1' AND pg_catalog.pg_encoding_to_char(contoencoding) = 'UTF8')`

async function disableBrokenConversions(pglite: PGliteLike, logger?: Pick<Logger, 'warn'>) {
  try {
    await pglite.exec(DISABLE_BROKEN_CONVERSIONS_SQL)
  }
  catch (error) {
    logger?.warn(`Could not turn off the encoding conversions PGlite cannot run; the statement guards still refuse the common ones: ${error instanceof Error
      ? error.message
      : String(error)}`)
  }
}

async function sessionReset(pglite: PGliteLike, synchronousCommit: boolean) {
  // PGlite's startup defaults do not restore the initial search path or session identity.
  const { rows } = await pglite.query<{ search_path: string, quoted_session_user: string }>(
    `SELECT current_setting('search_path') AS search_path, quote_ident(session_user) AS quoted_session_user`,
  )
  const { search_path: searchPath = DEFAULT_SEARCH_PATH, quoted_session_user: sessionUser = MAIN_DATABASE_NAME } = rows[0] ?? {}
  const sessionResetSql = `SET SESSION AUTHORIZATION ${sessionUser}; RESET ALL; SET search_path TO ${searchPath}; SET synchronous_commit TO ${synchronousCommit ? 'on' : 'off'};`
  await pglite.exec(sessionResetSql)
  return sessionResetSql
}

export const MAX_STACK_DEPTH = '200kB'
/**
 * A query cannot be cancelled inside PGlite: a spilling one (`generate_series(1, 1e9)`) filled the in-memory file system
 * until the process was killed, or wedged the server on disk. Past the limit it fails with 53400.
 */
export const MEMORY_TEMP_FILE_LIMIT = '1GB'
export const DISK_TEMP_FILE_LIMIT = '2GB'

export async function createPGlite(options: CreatePGliteOptions = {}): Promise<PGliteInstance> {
  const memory = options.dataDir === undefined || options.dataDir === MEMORY_DATA_DIR
  const synchronousCommit = options.synchronousCommit ?? !memory
  const extensions = await loadExtensions(options.extensions ?? [])
  const startParams = [
    ...PGlite.defaultStartParams,
    '-c',
    `${EXTENSION_POLICY_SETTING}=${options.autoCreateExtension ? 'on' : 'off'}`,
    // PGlite's wasm frames use V8's native stack, which Postgres does not measure: above about 300kB, deep recursion
    // overflows it before Postgres raises 54001, and that ends the engine. Locked against SET (settingsGuard).
    '-c',
    `max_stack_depth=${MAX_STACK_DEPTH}`,
    '-c',
    `temp_file_limit=${options.tempFileLimit ?? (memory ? MEMORY_TEMP_FILE_LIMIT : DISK_TEMP_FILE_LIMIT)}`,
    // PGlite drops its log output, but still copies a failing statement into it: one of about 100 MB exhausted the heap.
    '-c',
    'log_min_error_statement=panic',
  ]
  const pglite = new PGlite({
    dataDir: options.dataDir,
    extensions,
    loadDataDir: options.loadDataDir,
    startParams,
  })
  return { pglite, sessionResetSql: await initializeEngine(pglite, synchronousCommit, {
    readiness: pglite.waitReady,
    dataDir: memory
      ? undefined
      : options.dataDir,
    logger: options.logger,
  }), synchronousCommit }
}

/** Wraps an injected engine; it runs with synchronous commit: the periodic WAL flush needs Postgres 17. */
export async function wrapInjected(pglite: PGliteLike, logger?: Pick<Logger, 'warn'>): Promise<InjectedInstance> {
  return {
    injected: true,
    pglite,
    sessionResetSql: await initializeEngine(pglite, true, { logger }),
    synchronousCommit: true,
  }
}
