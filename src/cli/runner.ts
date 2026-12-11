import type { CallOptions, Method } from '../control/index.ts'
import type { Database } from '../database/index.ts'
import type { HomeLock, ProcessDeps, ServerInfo } from '../home/index.ts'
import type { OfflineOptions } from '../offline.ts'
import type { SeedConfirm, SeedService } from '../seed/index.ts'
import type { TransferService } from '../transfer/index.ts'
import { stat } from 'node:fs/promises'
import { join } from 'pathe'
import { callControl } from '../control/index.ts'
import { MEMORY_DATA_DIR } from '../defaults.ts'
import { SidegresError } from '../errors.ts'
import { canonicalPath, findByPort, findLiveServer, isProcessAlive, readRegisteredServer, readServerInfo, sameServerOwner } from '../home/index.ts'

/** Where a command looks for a server: a port (in-memory servers, via the per-port registry) and/or a home directory. */
export interface RunnerTarget {
  port?: number
  homeDir: string
  location?: { homeDir?: string, dataDir?: string }
  /** Settings for opening the data directory offline. */
  offline: OfflineOptions
  /** Offline commands that may create a new home (e.g. import into a fresh directory). Default false. */
  createHome?: boolean
}

export interface OnlineServer {
  readonly info: ServerInfo & { instanceId: string, homeDir: string, dataDir: string }
  call: (method: Method, params?: unknown, options?: CallOptions) => Promise<unknown>
  isClosed: () => Promise<boolean>
}

export interface OfflineHome {
  readonly home: HomeLock
  readonly homeDir: string
  readonly dataDir: string
  /** Opens the data directory under the held home; closed by the runner. */
  open: () => Promise<Database>
  /** The transfer service on the opened data directory; closed by the runner before the database. */
  transfer: () => Promise<TransferService>
  /** Seed service on `transfer()` with the configured seed; closed by the runner before the transfer service. */
  seed: (options?: { confirm?: SeedConfirm }) => Promise<SeedService>
}

export interface RunnerHandlers<T> {
  online: (server: OnlineServer) => Promise<T>
  /** Opt-in: work on the data directory when no server runs. Without it the runner never takes the home and throws `NOT_RUNNING`. */
  offline?: (home: OfflineHome) => Promise<T>
  /** The home is held by another command working offline. Default: `HOME_IN_USE`. */
  busy?: (holder: ServerInfo) => Promise<T>
}

export interface RunnerDeps extends ProcessDeps {
  tmpDir?: string
}

async function exists(path: string) {
  return stat(path).then(() => true, () => false)
}

function online(info: ServerInfo, controlSocket: string, deps: RunnerDeps): OnlineServer {
  const { instanceId, homeDir, dataDir, pid, port } = info
  if (instanceId === undefined || homeDir === undefined || dataDir === undefined) {
    throw new SidegresError('CONTROL_VERSION', `Server (pid ${pid}) has no instance identity. Restart it with this version of Sidegres.`)
  }
  return {
    info: {
      ...info,
      instanceId,
      homeDir,
      dataDir,
    },
    call: (method, params = null, options = {}) => callControl(controlSocket, method, params, { ...options, instanceId }),
    async isClosed() {
      // Read ownership after liveness so a clean exit cannot leave a stale observation.
      const alive = (deps.isAlive ?? isProcessAlive)(pid)
      const current = await readServerInfo(homeDir)
      const ownsHome = sameServerOwner(current, info)
      const registration = dataDir === MEMORY_DATA_DIR && port !== null
        ? await readRegisteredServer(port, deps)
        : null
      if (!ownsHome && !sameServerOwner(registration, info)) {
        return true
      }
      if ((ownsHome && current?.shutdownFailed) || !alive) {
        throw new SidegresError('STOP_FAILED', `Server (pid ${pid}) did not finish cleaning up ${homeDir}`, {
          details: { pid, homeDir, instanceId },
        })
      }
      return false
    },
  }
}

function homeInUse(homeDir: string, holder: ServerInfo) {
  return new SidegresError('HOME_IN_USE', `${homeDir} is in use by pid ${holder.pid} (${holder.mode})`, {
    details: {
      homeDir,
      pid: holder.pid,
      mode: holder.mode,
      port: holder.port,
    },
  })
}

export function hasPortAddress(target: RunnerTarget) {
  return target.port !== undefined && target.port !== 0
}

function canonicalDataDir(path: string) {
  return path === MEMORY_DATA_DIR
    ? Promise.resolve(path)
    : canonicalPath(path)
}

/** Resolves a port only against live records and holds the home for offline commands. */
export async function withServerOrOffline<T>(target: RunnerTarget, handlers: RunnerHandlers<T>, deps: RunnerDeps = {}): Promise<T> {
  const port = hasPortAddress(target)
    ? target.port
    : undefined
  const [homeDir, configuredHome, selectedData, entry] = await Promise.all([
    canonicalPath(target.homeDir),
    target.location?.homeDir === undefined || target.location.homeDir === target.homeDir
      ? undefined
      : canonicalPath(target.location.homeDir),
    target.location?.dataDir === undefined
      ? undefined
      : canonicalDataDir(target.location.dataDir),
    port === undefined
      ? null
      : findByPort(port, deps),
  ])
  const selectedHome = target.location?.homeDir === undefined
    ? undefined
    : configuredHome ?? homeDir

  function matchesPaths(info: ServerInfo, recordHome?: string) {
    return (recordHome === undefined || recordHome === info.homeDir)
      && (selectedHome === undefined || selectedHome === info.homeDir)
      && (selectedData === undefined || selectedData === info.dataDir)
  }

  function useServer(info: ServerInfo, controlSocket: string, recordHome?: string) {
    const server = online(info, controlSocket, deps)
    if (!matchesPaths(server.info, recordHome)) {
      throw new SidegresError('TARGET_MISMATCH', `Server on port ${server.info.port} uses home ${server.info.homeDir} and data ${server.info.dataDir}. Check the configured home and data directory.`, {
        details: {
          homeDir: selectedHome ?? recordHome,
          dataDir: selectedData,
          serverHomeDir: server.info.homeDir,
          serverDataDir: server.info.dataDir,
          port: server.info.port,
        },
      })
    }
    return handlers.online(server)
  }

  const registered = entry?.mode === 'server' && entry.port === port
    ? entry
    : null
  if (registered?.controlSocket && matchesPaths(registered)) {
    return useServer(registered, registered.controlSocket)
  }
  const holder = await findLiveServer(homeDir, deps)
  if (holder?.mode === 'server' && holder.controlSocket && (port === undefined || holder.port === port)) {
    return useServer(holder, holder.controlSocket, homeDir)
  }
  if (registered?.controlSocket) {
    return useServer(registered, registered.controlSocket)
  }

  if (holder !== null) {
    if (holder.mode === 'server' && holder.controlSocket) {
      throw new SidegresError('NOT_RUNNING', `No server on port ${port}; the server holding ${homeDir} listens on port ${holder.port ?? 'none'}`, {
        details: { homeDir, port, serverPort: holder.port },
      })
    }
    if (port === undefined && handlers.busy) {
      return handlers.busy(holder)
    }
    if (port === undefined) {
      throw homeInUse(homeDir, holder)
    }
  }

  const notRunning = new SidegresError('NOT_RUNNING', port === undefined
    ? `No server holds ${homeDir}`
    : `No server on port ${port}`, {
    details: { homeDir, port },
  })
  if (port !== undefined || handlers.offline === undefined || (!target.createHome && !await exists(homeDir))) {
    throw notRunning
  }
  const offline = handlers.offline
  const dataDir = selectedData ?? await canonicalDataDir(target.offline.dataDir ?? join(homeDir, 'data'))
  const settings = {
    ...target.offline,
    dir: homeDir,
    dataDir,
    expectedDataDir: dataDir,
  }

  const { acquireOfflineHome, createOfflineSeed, createOfflineTransfer, openOfflineDatabase } = await import('../offline.ts')
  const home = await acquireOfflineHome(homeDir)
  const session: { opened?: ReturnType<typeof openOfflineDatabase>, transfer?: TransferService, seed?: SeedService } = {}
  function open() {
    return session.opened ??= openOfflineDatabase(settings, home)
  }
  async function transfer() {
    const opened = await open()
    session.transfer ??= createOfflineTransfer({
      ...settings,
      ...opened,
    }, home)
    return session.transfer
  }
  try {
    return await offline({
      home,
      homeDir,
      dataDir,
      open: async () => (await open()).database,
      transfer,
      seed: async (options = {}) => {
        const service = await transfer()
        session.seed ??= createOfflineSeed({
          ...settings,
          ...options,
          transfer: service,
        })
        return session.seed
      },
    })
  }
  finally {
    const opened = await session.opened?.catch(() => undefined)
    await (session.seed?.close() ?? Promise.resolve())
      .finally(() => session.transfer?.close())
      .finally(() => opened?.close())
      .finally(home.release)
  }
}
