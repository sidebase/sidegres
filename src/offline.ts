import type { Database } from './database/index.ts'
import type { HomeLock } from './home/index.ts'
import type { Logger } from './logger.ts'
import type { SeedConfirm, SeedDefinition } from './seed/index.ts'
import process from 'node:process'
import { resolve } from 'pathe'
import { resolveServerDirs } from './createServer.ts'
import { PG_MAJOR } from './database/index.ts'
import { MEMORY_DATA_DIR } from './defaults.ts'
import { SidegresError } from './errors.ts'
import { acquireHome } from './home/index.ts'
import { silentLogger } from './logger.ts'
import { SeedService } from './seed/index.ts'
import { openStorage } from './storage.ts'
import { TransferService } from './transfer/index.ts'
import { TOOL_VERSION } from './version.ts'

export interface OfflineOptions {
  dir?: string
  dataDir?: string
  expectedDataDir?: string
  extensions?: string[]
  /** pg_trgm policy for staged databases (seed `after`, imports). */
  autoCreateExtension?: boolean
  syncCommit?: boolean
  logger?: Logger
  /** Left out of schema fingerprints and deltas, in addition to the defaults. */
  excludeTables?: string[]
  /** Refuse a missing data directory instead of creating an empty one (`NOT_RUNNING`), e.g. for export. */
  requireData?: boolean
  /** Configured seed, `null`/unset without one. */
  seed?: SeedDefinition | null
  /** Seed paths and `after` resolve against it. Default: the working directory. */
  configDir?: string
}

export interface OfflineSession {
  readonly database: Database
  readonly home: HomeLock
  readonly dataDir: string
  readonly transfer: TransferService
  /** Aborts a running transfer, flushes, closes the database and releases the home. */
  close: () => Promise<void>
}

/** Takes the home directory for a CLI command working without a server (`server.json` mode `offline`). */
export function acquireOfflineHome(homeDir: string) {
  return acquireHome(homeDir, {
    pid: process.pid,
    mode: 'offline',
    port: null,
    hosts: [],
    controlSocket: null,
    startedAt: new Date().toISOString(),
    toolVersion: TOOL_VERSION,
    pgMajor: PG_MAJOR,
  })
}

/** Acquires the persistent database under an already-held home. */
export async function openOfflineDatabase(options: OfflineOptions, home: HomeLock): Promise<Pick<OfflineSession, 'database' | 'dataDir' | 'close'>> {
  const { dataDir: requestedDataDir } = resolveServerDirs({ dir: home.homeDir, dataDir: options.dataDir })
  if (requestedDataDir === MEMORY_DATA_DIR) {
    throw new SidegresError('USAGE', 'An in-memory database exists only inside its server; address the running server with --port')
  }
  return openStorage({
    dataDir: requestedDataDir,
    expectedDataDir: options.expectedDataDir,
    home,
    logger: options.logger ?? silentLogger,
    database: { borrowAfterMs: 0, lockTimeoutMs: 0, backgroundTasks: false },
    extensions: options.extensions,
    synchronousCommit: options.syncCommit,
    requireData: options.requireData,
  })
}

/** Transfer service for a CLI command working without a server. */
export function createOfflineTransfer(options: OfflineOptions & { database: Database, dataDir: string }, home: HomeLock) {
  return new TransferService({
    database: options.database,
    home: { homeDir: home.homeDir, dataDir: options.dataDir },
    logger: options.logger ?? silentLogger,
    options: {
      extensions: options.extensions ?? [],
      synchronousCommit: options.syncCommit ?? true,
      autoCreateExtension: options.autoCreateExtension,
      excludeTables: options.excludeTables ?? [],
    },
  })
}

/** Seed service on an offline transfer service; close it before the transfer service. */
export function createOfflineSeed(options: Pick<OfflineOptions, 'seed' | 'configDir' | 'logger'> & { transfer: TransferService, confirm?: SeedConfirm }) {
  return new SeedService({
    transfer: options.transfer,
    definition: options.seed ?? null,
    logger: options.logger ?? silentLogger,
    configDir: resolve(options.configDir ?? process.cwd()),
    ...(options.confirm === undefined
      ? {}
      : { confirm: options.confirm }),
  })
}

/** Acquires the home with mode `offline` and opens the database; `close()` undoes both. */
export async function openOffline(options: OfflineOptions): Promise<OfflineSession> {
  const { homeDir } = resolveServerDirs(options)
  const home = await acquireOfflineHome(homeDir)
  let opened: Awaited<ReturnType<typeof openOfflineDatabase>>
  try {
    opened = await openOfflineDatabase(options, home)
  }
  catch (error) {
    await home.release()
    throw error
  }
  const { database, dataDir } = opened
  const transfer = createOfflineTransfer({ ...options, database, dataDir }, home)
  let closing: Promise<void> | null = null
  return {
    database,
    home,
    dataDir,
    transfer,
    close: () => {
      closing ??= transfer.close().finally(opened.close).finally(home.release)
      return closing
    },
  }
}
