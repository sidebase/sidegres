import type { StatusResult } from './control/index.ts'
import type { Database, EngineExitKind, PGliteLike } from './database/index.ts'
import type { HomeLock } from './home/index.ts'
import type { Logger } from './logger.ts'
import type { SeedAuto, SeedConfirm, SeedDefinition, SeedOperations, SeedStartupResult } from './seed/index.ts'
import type { ConnectionRegistry, WireServer } from './server/index.ts'
import type { ProgressCallback } from './transfer/index.ts'
import type { TransferOperations } from './transfer/types.ts'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, rm, stat } from 'node:fs/promises'
import process from 'node:process'
import { dirname, resolve } from 'pathe'
import { z } from 'zod'
import { MAIN_ALIAS_SHADOW_CONFLICT, mainAliasConflictsWithShadow, mainDatabaseAliasesSchema, maxConnectionsSchema, shadowDatabaseNameSchema } from './config/schema.ts'
import { createControlServer } from './control/index.ts'
import { createPGlite, lowDiskSpace, PG_MAJOR, PGLITE_VERSION, reconcileAutoCreateExtension } from './database/index.ts'
import { DEFAULT_BORROW_AFTER_MS, DEFAULT_HOME_DIR_NAME, DEFAULT_HOSTS, DEFAULT_LOCK_TIMEOUT_MS, DEFAULT_MAX_CONNECTIONS, DEFAULT_PORT, DEFAULT_SHADOW_DATABASE, MEMORY_DATA_DIR } from './defaults.ts'
import { describeError, SidegresError } from './errors.ts'
import { acquireHome, canonicalPath, controlSocketPath, createTempHome, errorCode, listSnapshots, readCaptureFile, readPgMajor, readServerInfo, registerByPort, removeTempHome, sameServerOwner, tempHomePath } from './home/index.ts'
import { silentLogger } from './logger.ts'
import { ShadowDatabases, TransactionSharing } from './prisma/index.ts'
import { createRecoveryBudget } from './recoveryBudget.ts'
import { isSeedDefinition, SeedService } from './seed/index.ts'
import { seedHandlers, seedNotConfiguredHandlers } from './seedHandlers.ts'
import { ADMIN_SHUTDOWN_SQLSTATE, createWireServer, probePort, readServerParams, urls } from './server/index.ts'
import { openStorage } from './storage.ts'
import { TransferService } from './transfer/index.ts'
import { transferHandlers } from './transferHandlers.ts'
import { TOOL_VERSION } from './version.ts'

export { MEMORY_DATA_DIR }
export interface CreateServerOptions {
  port?: number | undefined
  hosts?: string[] | undefined
  /** Additional case-sensitive database names that route to the main database. */
  mainDatabaseAliases?: readonly string[] | undefined
  /** Home directory. Default `./.sidegres`, or `<dataDir>.sidegres` if `dataDir` is set; a temp directory in memory mode. */
  dir?: string | undefined
  /** `memory://` for in-memory. */
  dataDir?: string | undefined
  extensions?: string[] | undefined
  /** Create pg_trgm in public at startup and when public is recreated. Requires pg_trgm in extensions. */
  autoCreateExtension?: boolean | undefined
  syncCommit?: boolean | undefined
  prisma?: {
    shadowDatabase?: string | false | undefined
    borrowAfterMs?: number | undefined
  } | undefined
  /** End a connection that holds the lock longer than this while others wait. `0` = off (default). */
  lockTimeoutMs?: number | undefined
  /** Clients past this many open connections get FATAL `53300`. Default `100`. */
  maxConnections?: number | undefined
  /** Tables left out of schema fingerprints and deltas, in addition to the defaults (`table`, `schema.table`, `schema.*`). */
  delta?: { excludeTables?: string[] | undefined } | undefined
  /** Empty file created when listening and removed at close. */
  healthFile?: string | undefined
  /** Called for a `shutdown` control request (`sidegres stop`). Default: `close()`. */
  onShutdownRequest?: (() => void) | undefined
  /** Called after PGlite exited unexpectedly (logged already); the server cannot run queries any more. Default: `close()`. */
  onFatal?: ((error: SidegresError) => void) | undefined
  logger?: Logger | undefined
  /**
   * Advanced: opens the data directory with another engine, e.g. an older PGlite version. Skips the Postgres major check
   * and the WAL flush; transfers and extensions are unavailable.
   */
  pglite?: ((dataDir: string) => Promise<PGliteLike>) | undefined
  /** Seed definition (`defineSeed`, `localDir`, ...). Not with an injected `pglite` engine. */
  seed?: SeedDefinition | undefined
  /** Overrides `seed.auto`. */
  seedAuto?: SeedAuto | undefined
  /** Asked before a full seed drops data. Default: refuse (returns false). */
  seedConfirm?: SeedConfirm | undefined
  /** Progress of seed operations called without their own `onProgress`. */
  onSeedProgress?: ProgressCallback | undefined
  /** Relative seed paths and `after` resolve against it. Default: the working directory. */
  configDir?: string | undefined
  /** The loaded config file; a later change makes `seed.*` calls and `seed status` warn. */
  configFile?: string | undefined
  /** Aborts the startup seed; `createServer` then rejects with `ABORTED` and leaves nothing behind. */
  signal?: AbortSignal | undefined
}

/** CLI-only switches. */
export interface InternalCreateServerOptions extends CreateServerOptions {
  /** The caller logs a startup seed hint itself (after its banner). */
  deferSeedHints?: boolean
  /** The caller shows a refused startup question (`refused` in the result), so the seed service does not log it. */
  quietSeedRefusal?: boolean
  /** mtime of `configFile` when the caller loaded it; default: read at start. */
  configMtimeMs?: number
}

export type { PGliteLike }
export type LockStatusResult = StatusResult['lock']
export type { StatusResult }

export interface SidegresServer {
  readonly port: number
  readonly hosts: string[]
  /** e.g. postgres://postgres@localhost:5432/postgres */
  readonly url: string
  readonly shadowUrl: string | null
  /** Absolute path or `memory://`. */
  readonly dataDir: string
  readonly homeDir: string
  /** Postgres `server_version`, e.g. `18.1`. */
  readonly pgVersion: string
  readonly pgliteVersion: string
  status: () => Promise<StatusResult>
  readonly transfer: TransferOperations
  readonly seed: SeedOperations
  /** Outcome of the automatic seed action at start; `null` without a seed. */
  readonly seedStartup: SeedStartupResult | null
  close: () => Promise<void>
}

export interface InternalSidegresServer extends SidegresServer {
  readonly transfer: TransferService
  readonly seed: SeedService
  /** `status()` without starting a seed staleness check (never waits for the database lock), for polled screens. */
  passiveStatus: () => Promise<StatusResult>
}

const ms = z.number().int().min(0)
/**
 * A disk database reopens after an engine exit, at most this often per window; more exits shut the server down. Lost
 * answers (one bad statement) do not count here.
 */
const MAX_RECOVERIES = 3
const RECOVERY_WINDOW_MS = 60_000
/** Each reopen keeps the exited engine's memory and files (about 165 MB, 50 descriptors): at most this many per process. */
const MAX_TOTAL_RECOVERIES = 5
const ENGINE_STOPPED_MESSAGE = 'terminating connection because the PGlite engine stopped; reconnect'
const STACK_REOPEN_MESSAGE = 'terminating connection because the database reopens after repeated stack overflows; reconnect'
/** Stack overflows a disk engine recovers from before it is reopened. */
const STACK_OVERFLOW_REOPEN_LIMIT = 10
const nonEmpty = z.string().min(1)
const optionsSchema = z.object({
  port: z.number().int().min(0).max(65_535).optional(),
  hosts: z.array(nonEmpty).min(1).optional(),
  mainDatabaseAliases: mainDatabaseAliasesSchema.optional(),
  dir: nonEmpty.optional(),
  dataDir: nonEmpty.optional(),
  extensions: z.array(nonEmpty).optional(),
  autoCreateExtension: z.boolean().optional(),
  syncCommit: z.boolean().optional(),
  prisma: z.object({
    shadowDatabase: z.union([
      shadowDatabaseNameSchema,
      z.literal(false),
    ]).optional(),
    borrowAfterMs: ms.optional(),
  }).optional(),
  lockTimeoutMs: ms.optional(),
  maxConnections: maxConnectionsSchema.optional(),
  delta: z.object({
    excludeTables: z.array(nonEmpty).optional(),
  }).optional(),
  healthFile: nonEmpty.optional(),
  configDir: nonEmpty.optional(),
  configFile: nonEmpty.optional(),
  seedAuto: z.union([
    z.literal(false),
    z.enum(['if-empty', 'refresh']),
  ]).optional(),
}).refine(options => options.autoCreateExtension !== true || options.extensions?.includes('pg_trgm') === true, {
  path: ['autoCreateExtension'],
  error: 'requires pg_trgm in extensions (CLI: -x pg_trgm)',
}).refine(options => !mainAliasConflictsWithShadow(options.mainDatabaseAliases, options.prisma?.shadowDatabase), {
  path: ['mainDatabaseAliases'],
  error: MAIN_ALIAS_SHADOW_CONFLICT,
})

function validate(options: InternalCreateServerOptions) {
  if (options.pglite !== undefined && options.autoCreateExtension === true) {
    throw new SidegresError('USAGE', 'autoCreateExtension requires the bundled PGlite engine')
  }
  if (options.pglite !== undefined && (options.extensions?.length ?? 0) > 0) {
    throw new SidegresError('USAGE', 'extensions cannot be combined with an injected pglite engine; load them in the factory')
  }
  if (options.pglite !== undefined && options.seed !== undefined) {
    throw new SidegresError('USAGE', 'seed cannot be combined with an injected pglite engine; transfers are unavailable')
  }
  const { logger: _logger, onShutdownRequest: _onShutdownRequest, onFatal: _onFatal, pglite: _pglite, seed, seedConfirm: _seedConfirm, onSeedProgress: _onSeedProgress, signal: _signal, deferSeedHints: _deferSeedHints, quietSeedRefusal: _quietSeedRefusal, configMtimeMs: _configMtimeMs, ...values } = options
  const result = optionsSchema.safeParse(values)
  const issues = result.success
    ? []
    : result.error.issues.map(issue => ({
        source: 'option',
        key: issue.path.map(String).join('.'),
        message: issue.message,
      }))
  if (seed !== undefined && !isSeedDefinition(seed)) {
    issues.push({ source: 'option', key: 'seed', message: 'expected a seed definition (defineSeed, localDir, githubRelease)' })
  }
  if (issues.length === 0) {
    return
  }
  throw new SidegresError('CONFIG_INVALID', `Invalid settings:\n${issues.map(issue => `  ${issue.key}: ${issue.message}`).join('\n')}`, {
    details: { issues },
  })
}

export function resolveServerDirs(options: Pick<CreateServerOptions, 'dir' | 'dataDir'>) {
  if (options.dataDir === MEMORY_DATA_DIR) {
    return {
      dataDir: MEMORY_DATA_DIR,
      homeDir: options.dir
        ? resolve(options.dir)
        : tempHomePath(),
    }
  }
  const explicitDataDir = options.dataDir
    ? resolve(options.dataDir)
    : null
  const homeDir = options.dir
    ? resolve(options.dir)
    : explicitDataDir === null
      ? resolve(DEFAULT_HOME_DIR_NAME)
      : `${explicitDataDir}${DEFAULT_HOME_DIR_NAME}`
  return { dataDir: explicitDataDir ?? resolve(homeDir, 'data'), homeDir }
}

async function createHealthFile(path: string) {
  await mkdir(dirname(path), { recursive: true })
  const file = await open(path, 'wx').catch((error: unknown) => {
    if (errorCode(error) === 'EEXIST') {
      throw new SidegresError('FILE_EXISTS', `Health file ${path} already exists. Use a new path or remove the stale marker after checking the server has stopped.`, {
        cause: error,
        details: { path },
      })
    }
    throw error
  })
  return async () => {
    try {
      const identity = await file.stat({ bigint: true })
      let current = await lstat(path, { bigint: true })
      if (!current.isFile() || current.ino !== identity.ino || current.size !== 0n) {
        return
      }
      if (process.platform === 'win32' && current.dev !== identity.dev) {
        // Windows path and handle stats can report different volume IDs.
        const candidate = await open(path, 'r')
        try {
          current = await candidate.stat({ bigint: true })
        }
        finally {
          await candidate.close()
        }
      }
      if (current.isFile() && current.dev === identity.dev && current.ino === identity.ino && current.size === 0n) {
        await rm(path, { force: true })
      }
    }
    catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        throw error
      }
    }
    finally {
      await file.close()
    }
  }
}

/** `true` once the file's mtime differs from now (or it disappeared); always `false` without a file. */
async function configWatch(file: string | undefined, loadedMtimeMs: number | undefined): Promise<() => Promise<boolean>> {
  if (file === undefined)
    return async () => false
  const mtime = () => stat(file).then(stats => stats.mtimeMs, () => null)
  const loaded = loadedMtimeMs ?? await mtime()
  return async () => await mtime() !== loaded
}

/** Runs registered cleanups in reverse order; every one runs, the first error is rethrown. */
function cleanupStack(logger: Logger) {
  const steps: Array<() => Promise<unknown>> = []
  return {
    push(step: () => Promise<unknown>) {
      steps.push(step)
    },
    async unwind() {
      let firstError: unknown = null
      for (const step of steps.splice(0).reverse()) {
        try {
          await step()
        }
        catch (error) {
          logger.warn(`Cleanup failed: ${describeError(error)}`)
          firstError ??= error
        }
      }
      if (firstError !== null) {
        throw firstError
      }
    },
  }
}

/**
 * Starts a server; resolves when it listens. Installs no signal handlers.
 * Order: validate, acquire home and data locks, swap recovery, legacy lock, major check, open, port probe and startup
 * seed (with a seed), listen,
 * update `server.json`, per-port registry (memory), health file. `close()` and failures undo it in reverse.
 */
export async function createServer(options: InternalCreateServerOptions = {}): Promise<InternalSidegresServer> {
  validate(options)
  const mainDatabaseAliases = new Set(options.mainDatabaseAliases)
  const logger = options.logger ?? silentLogger
  const extensions = options.extensions ?? []
  const autoCreateExtension = options.autoCreateExtension ?? false
  const borrowAfterMs = options.prisma?.borrowAfterMs ?? DEFAULT_BORROW_AFTER_MS
  const shadowDatabase = options.prisma?.shadowDatabase ?? DEFAULT_SHADOW_DATABASE
  const { dataDir: requestedDataDir, homeDir } = resolveServerDirs(options)
  const memory = requestedDataDir === MEMORY_DATA_DIR
  const instanceId = randomUUID()
  let dataDir = requestedDataDir
  const synchronousCommit = options.syncCommit ?? !memory
  const healthFile = options.healthFile
    ? resolve(options.healthFile)
    : null
  const cleanup = cleanupStack(logger)
  const startupReady = Promise.withResolvers<boolean>()

  let home: HomeLock
  let database: Database
  let wire: WireServer
  let transfer: TransferService
  let seed: SeedService
  let seedStartup: SeedStartupResult | null = null
  let serverParams: Record<string, string>
  let releaseHome: (() => Promise<void>) | undefined
  let removeTemporaryHome: (() => Promise<boolean>) | undefined
  async function removeHome() {
    if (!await removeTemporaryHome?.()) {
      await releaseHome?.()
    }
  }
  async function markShutdownFailed() {
    if (sameServerOwner(await readServerInfo(homeDir), home.info)) {
      await home.update({ shutdownFailed: true })
    }
  }
  let closing: Promise<void> | null = null
  function close() {
    closing ??= cleanup.unwind()
      .then(async () => {
        await removeHome()
      })
      .catch(async (error: unknown) => {
        await markShutdownFailed().catch(() => {})
        throw error
      })
    return closing
  }
  let lastCaptureProblem: string | null = null
  /** Warns once per distinct problem: status is polled. */
  async function captureStatus(): Promise<Pick<StatusResult, 'capture' | 'captureProblem'>> {
    const { state, problem } = await readCaptureFile(homeDir)
    if (problem !== null && problem !== lastCaptureProblem) {
      logger.warn(`ignoring the capture: ${problem}`)
    }
    lastCaptureProblem = problem
    return problem === null
      ? { capture: state }
      : { capture: null, captureProblem: problem }
  }

  async function status(read: { recheckStale?: boolean } = {}): Promise<StatusResult> {
    const { url, shadowUrl } = urls(wire.port, wire.hosts, shadowDatabase)
    return {
      running: true,
      server: {
        ...home.info,
        uptimeMs: Math.max(0, Date.now() - Date.parse(home.info.startedAt)),
      },
      url,
      shadowUrl,
      connections: wire.registry.list(),
      lock: database.lock.status(),
      ...await captureStatus(),
      snapshots: (await listSnapshots(homeDir)).map(({ name, createdAt, sizeBytes }) => ({ name, createdAt, sizeBytes })),
      seed: options.seed === undefined
        ? null
        : await seed.summary(read),
    }
  }
  /** Set once startup is done; before that, an engine exit fails the startup, which unwinds its own cleanup. */
  let started = false
  let startupEngineExit: SidegresError | null = null
  const recoveries = createRecoveryBudget({
    maxPerWindow: MAX_RECOVERIES,
    windowMs: RECOVERY_WINDOW_MS,
    maxTotal: MAX_TOTAL_RECOVERIES,
  })
  function engineExited(error: SidegresError, kind: EngineExitKind) {
    if (!started) {
      logger.error(`${error.message}. Shutting down.${restartAdvice()}`)
      startupEngineExit ??= error
      return
    }
    const verdict = memory || options.pglite !== undefined || closing !== null
      ? null
      : recoveries.take(kind, Date.now())
    if (verdict === 'total') {
      logger.error(`${error.message}. The database was reopened ${recoveries.total} times already, and each keeps the old engine's memory: shutting down.`)
      shutDownAfterExit(error)
      return
    }
    if (verdict === 'reopen') {
      logger.error(`${error.message}. Reopening the database from ${dataDir}.`)
      recoverEngine().catch((recoveryError: unknown) => {
        const disk = lowDiskSpace(dataDir)
        logger.error(`Reopening the database failed: ${describeError(recoveryError)}${disk === null
          ? ''
          : ` (${disk})`}. Shutting down.${restartAdvice()}`)
        shutDownAfterExit(error)
      })
      return
    }
    logger.error(`${error.message}. Shutting down.${restartAdvice()}`)
    shutDownAfterExit(error)
  }
  /** Disk only: what to do before starting again when the disk is full. */
  function restartAdvice() {
    return !memory && lowDiskSpace(dataDir) !== null
      ? ' Free some space, then start the server again.'
      : ''
  }
  /** Disk only: the engine on the data directory again. */
  async function openDataDir() {
    // Never let PGlite initialise a missing directory: that would serve an empty database.
    if (await readPgMajor(dataDir) === null) {
      throw new SidegresError('PGLITE_EXITED', `${dataDir} is missing or not a data directory`)
    }
    return createPGlite({
      dataDir,
      extensions,
      synchronousCommit,
      autoCreateExtension,
      logger,
    })
  }
  /** Disk only: committed data is on disk, and Postgres replays its WAL on open. */
  async function recoverEngine() {
    // After the failing message got its own answer.
    await new Promise(resolve => setImmediate(resolve))
    wire.registry.terminateForSwap(ADMIN_SHUTDOWN_SQLSTATE, ENGINE_STOPPED_MESSAGE)
    await database.recover(openDataDir)
    logger.info('Database reopened; clients can reconnect.')
  }
  let plannedReopen: Promise<void> | null = null
  /**
   * Disk only: a healthy engine closed and opened again once the lock is free, outside the recovery budget. Stack
   * overflows it recovered from may have left memory and extension state behind.
   */
  function reopenAfterStackOverflows() {
    if (plannedReopen !== null || closing !== null)
      return
    plannedReopen = database.runInternal('reopen', async () => {
      if (closing !== null)
        return
      logger.warn(`Reopening the database after ${STACK_OVERFLOW_REOPEN_LIMIT} stack overflows; connections are closed.`)
      wire.registry.terminateForSwap(ADMIN_SHUTDOWN_SQLSTATE, STACK_REOPEN_MESSAGE)
      await database.replaceInstance(openDataDir)
      logger.info('Database reopened; clients can reconnect.')
    }).catch((error: unknown) => {
      // A reopen racing a normal close: the close reports for itself.
      if (closing !== null)
        return
      if (database.hasInstance) {
        logger.error(`Reopening the database failed: ${describeError(error)}`)
        return
      }
      logger.error(`Reopening the database failed: ${describeError(error)}. Shutting down.${restartAdvice()}`)
      shutDownAfterExit(new SidegresError('PGLITE_EXITED', `Reopening the database failed: ${describeError(error)}`, { cause: error }))
    }).finally(() => {
      plannedReopen = null
    })
  }
  function shutDownAfterExit(error: SidegresError) {
    if (options.onFatal) {
      options.onFatal(error)
      return
    }
    if (closing === null) {
      close().catch((closeError: unknown) => logger.error(`Shutdown failed: ${closeError instanceof Error
        ? closeError.message
        : String(closeError)}`))
    }
  }
  let shutdownRequested = false
  function requestShutdown() {
    // Repeated `stop` requests are no-ops; only signals escalate to a forced exit.
    if (shutdownRequested || closing !== null) {
      return
    }
    shutdownRequested = true
    if (options.onShutdownRequest) {
      options.onShutdownRequest()
      return
    }
    close().catch((error: unknown) => logger.error(`Shutdown failed: ${describeError(error)}`))
  }

  try {
    if (memory) {
      await createTempHome(homeDir)
    }
    home = await acquireHome(homeDir, {
      pid: process.pid,
      mode: 'server',
      port: null,
      hosts: [],
      controlSocket: null,
      startedAt: new Date().toISOString(),
      toolVersion: TOOL_VERSION,
      pgMajor: PG_MAJOR,
      instanceId,
      homeDir: await canonicalPath(homeDir),
      dataDir: requestedDataDir,
    })
    releaseHome = home.release
    if (memory && options.dir === undefined) {
      removeTemporaryHome = () => removeTempHome(homeDir)
    }
    const storage = await openStorage({
      dataDir: requestedDataDir,
      home,
      logger,
      database: {
        borrowAfterMs,
        lockTimeoutMs: options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
        backgroundTasks: true,
        // A memory database cannot reopen: it keeps its engine.
        ...(memory || options.pglite !== undefined
          ? {}
          : { stackOverflowLimit: STACK_OVERFLOW_REOPEN_LIMIT }),
      },
      extensions,
      synchronousCommit,
      autoCreateExtension,
      factory: options.pglite,
      onEngineExit: engineExited,
      onStackOverflows: reopenAfterStackOverflows,
    })
    const { instance, database: db } = storage
    dataDir = storage.dataDir
    database = db
    cleanup.push(storage.close)
    if (!('injected' in instance)) {
      await reconcileAutoCreateExtension(instance, autoCreateExtension)
    }
    serverParams = await readServerParams(instance)
    const port = options.port ?? DEFAULT_PORT
    const listenHosts = options.hosts ?? [...DEFAULT_HOSTS]
    let registry: ConnectionRegistry | null = null
    const service = new TransferService({
      database: db,
      home: { homeDir, dataDir },
      connections: {
        terminateForSwap: () => registry?.terminateForSwap() ?? 0,
      },
      logger,
      options: {
        extensions,
        synchronousCommit,
        autoCreateExtension,
        excludeTables: options.delta?.excludeTables ?? [],
      },
    })
    transfer = service
    // Runs before the database closes: a transfer never keeps using a closing database.
    cleanup.push(() => service.close())
    const configChanged = await configWatch(options.configFile, options.configMtimeMs)
    const seedService = new SeedService({
      transfer: service,
      definition: options.seed ?? null,
      logger,
      configDir: resolve(options.configDir ?? '.'),
      configChanged,
      ...(options.seedConfirm === undefined
        ? {}
        : { confirm: options.seedConfirm }),
      ...(options.onSeedProgress === undefined
        ? {}
        : { onProgress: options.onSeedProgress }),
    })
    seed = seedService
    cleanup.push(() => seedService.close())
    if (options.seed !== undefined) {
      await probePort(port, listenHosts)
      seedStartup = await seedService.startup({
        ...(options.quietSeedRefusal === true
          ? { quietRefusal: true }
          : {}),
        ...(options.seedAuto === undefined
          ? {}
          : { auto: options.seedAuto }),
        ...(options.signal === undefined
          ? {}
          : { signal: options.signal }),
      })
    }
    const listener = await createWireServer({
      database,
      sharing: new TransactionSharing({ logger }),
      shadow: new ShadowDatabases({
        options: {
          shadowDatabase,
          extensions,
          synchronousCommit,
          borrowAfterMs,
        },
        logger,
      }),
      options: {
        port,
        hosts: listenHosts,
        mainDatabaseAliases,
        serverParams,
        maxConnections: options.maxConnections ?? DEFAULT_MAX_CONNECTIONS,
      },
      logger,
    })
    wire = listener
    registry = listener.registry
    cleanup.push(() => listener.close())
    // Again after the listener: operations stop before its connections close (both closes are idempotent).
    cleanup.push(() => service.close())
    cleanup.push(() => seedService.close())

    const control = await createControlServer({
      path: controlSocketPath(homeDir),
      instanceId,
      logger,
      handlers: {
        ...transferHandlers(transfer),
        ...(options.seed === undefined
          ? {
              ...seedNotConfiguredHandlers(),
              'seed.prune': seedHandlers(seed)['seed.prune'],
            }
          : seedHandlers(seed, { configChanged, logger })),
        status: async () => status(),
        shutdown: async () => {
          if (!await startupReady.promise) {
            throw new SidegresError('NOT_RUNNING', 'Server did not finish starting')
          }
          // After the reply is flushed; closing waits for running control requests.
          setImmediate(requestShutdown)
          return { stopping: true }
        },
      },
    })
    cleanup.push(() => control.close())

    await home.update({
      port: wire.port,
      hosts: [...wire.hosts],
      controlSocket: control.path,
      dataDir,
    })
    if (memory) {
      const registration = await registerByPort(wire.port, home.info)
      cleanup.push(registration.unregister)
    }
    if (healthFile !== null) {
      cleanup.push(await createHealthFile(healthFile))
    }
    if (seedStartup?.action === 'hint' && seedStartup.message !== undefined && options.deferSeedHints !== true) {
      logger.info(seedStartup.message)
    }
    if (options.seed !== undefined) {
      const updateCheck = new AbortController()
      const checked = seedService.checkForUpdate({ signal: updateCheck.signal })
      cleanup.push(async () => {
        updateCheck.abort()
        await checked
      })
    }
    if (startupEngineExit !== null) {
      throw startupEngineExit
    }
    started = true
    startupReady.resolve(true)
  }
  catch (error) {
    startupReady.resolve(false)
    await cleanup.unwind().catch(() => {})
    await removeHome().catch(() => {})
    throw error
  }

  const port = wire.port
  const hosts = [...wire.hosts]
  const { url, shadowUrl } = urls(port, hosts, shadowDatabase)
  const pgVersion = serverParams.server_version ?? PG_MAJOR
  logger.debug(`PGlite ${pgVersion} listening on port ${port}`)

  return {
    port,
    hosts,
    url,
    shadowUrl,
    dataDir,
    homeDir,
    pgVersion,
    pgliteVersion: PGLITE_VERSION,
    status: async () => status(),
    passiveStatus: async () => status({ recheckStale: false }),
    transfer,
    seed,
    seedStartup,
    close,
  }
}
