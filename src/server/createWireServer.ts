import type { Clock, Database } from '../database/index.ts'
import type { Logger } from '../logger.ts'
import type { ShadowDatabases, TransactionSharing } from '../prisma/index.ts'
import net from 'node:net'
import { reportAcceptErrors } from '../acceptErrors.ts'
import { resolveClock } from '../database/index.ts'
import { SidegresError } from '../errors.ts'
import { errorResponse } from '../protocol/index.ts'
import { ADVISORY_LOCKS_PER_CONNECTION, AdvisoryLocks } from './advisoryLocks.ts'
import { ClientConnection, TERMINATE_GRACE_MS, TOO_MANY_CLIENTS_MESSAGE, TOO_MANY_CLIENTS_SQLSTATE } from './ClientConnection.ts'
import { ConnectionRegistry } from './ConnectionRegistry.ts'
import { FrameBudget } from './FrameBudget.ts'
import { isLoopback } from './hosts.ts'
import { ListenChannels } from './listenChannels.ts'

export interface WireServerOptions {
  /** `0` = random free port; the first host picks it for the others. */
  port: number
  hosts: readonly string[]
  mainDatabaseAliases: ReadonlySet<string>
  /** ParameterStatus values sent after startup. */
  serverParams: Readonly<Record<string, string>>
  /**
   * Clients past this many started connections get FATAL `53300`, like Postgres `max_connections`. Sockets before their
   * startup packet do not count; past twice this many of them, new sockets are refused at once.
   */
  maxConnections: number
}

export interface WireServerDeps {
  database: Database
  sharing: TransactionSharing
  shadow: ShadowDatabases
  options: WireServerOptions
  logger: Logger
  clock?: Partial<Clock>
  /** Default: a new budget of `FRAME_BUDGET_BYTES` for this server. */
  frameBudget?: FrameBudget
}

export interface WireServer {
  readonly port: number
  /** Hosts actually listening. */
  readonly hosts: readonly string[]
  readonly registry: ConnectionRegistry
  /** Stops listening, closes every connection with FATAL `57P01` and waits for their cleanup. */
  close: () => Promise<void>
}

function listen(host: string, port: number, onConnection: (socket: net.Socket) => void, logger: Logger) {
  return new Promise<net.Server>((resolve, reject) => {
    const server = net.createServer(onConnection)
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      reportAcceptErrors(server, message => logger.error(`could not accept new connection on ${host}:`, message))
      resolve(server)
    })
  })
}

/**
 * Answers before the startup packet, like the Postgres postmaster when it has no free backend slot. Reads and drops the
 * input, so the peer's FIN closes the socket, and destroys it after a grace period if the peer keeps its side open.
 */
function refuseTooManyClients(socket: net.Socket, clock: Clock) {
  const timer = clock.setTimeout(() => socket.destroy(), TERMINATE_GRACE_MS)
  timer.unref()
  socket.once('close', () => clock.clearTimeout(timer))
  socket.on('error', () => socket.destroy())
  socket.resume()
  socket.end(errorResponse(TOO_MANY_CLIENTS_MESSAGE, { severity: 'FATAL', code: TOO_MANY_CLIENTS_SQLSTATE }))
}

function closeListener(server: net.Server) {
  return new Promise<void>((resolve) => {
    server.close(() => resolve())
  })
}

function errorMessage(error: unknown) {
  return error instanceof Error
    ? error.message
    : String(error)
}

export async function createWireServer(deps: WireServerDeps): Promise<WireServer> {
  const { database, sharing, shadow, options, logger } = deps
  const clock = resolveClock(deps.clock ?? {})
  const registry = new ConnectionRegistry()
  const frameBudget = deps.frameBudget ?? new FrameBudget()
  const listenChannels = new ListenChannels()
  const advisoryLocks = new AdvisoryLocks({ maxEntries: ADVISORY_LOCKS_PER_CONNECTION * Math.max(options.maxConnections, 100) })
  const onConnection = (socket: net.Socket) => {
    const maxPending = options.maxConnections * 2
    if (registry.pendingCount >= maxPending) {
      logger.warn(`Refused a connection: ${registry.pendingCount} connections have not sent their startup packet yet`)
      refuseTooManyClients(socket, clock)
      return
    }
    void new ClientConnection({
      socket,
      database,
      sharing,
      shadow,
      registry,
      maxConnections: options.maxConnections,
      mainDatabaseAliases: options.mainDatabaseAliases,
      serverParams: options.serverParams,
      logger,
      clock,
      frameBudget,
      advisoryLocks,
      listenChannels,
    })
  }

  const servers: net.Server[] = []
  const hosts: string[] = []
  let port = options.port
  for (const host of options.hosts) {
    try {
      const server = await listen(host, port, onConnection, logger)
      const address = server.address()
      // With port 0 the first listener picks the port for the others.
      port = typeof address === 'object' && address
        ? address.port
        : port
      servers.push(server)
      hosts.push(host)
    }
    catch (error) {
      if (servers.length === 0) {
        throw new SidegresError('PORT_IN_USE', `Cannot listen on ${host}:${port}: ${errorMessage(error)}`, { cause: error })
      }
      // E.g. no IPv6 on this machine.
      logger.warn(`Not listening on ${host}:`, errorMessage(error))
    }
  }

  const exposed = hosts.filter(host => !isLoopback(host))
  if (exposed.length > 0) {
    logger.warn(`Listening on ${exposed.join(', ')} without authentication; anyone who can reach it has full access`)
  }

  let closing: Promise<void> | null = null
  async function close() {
    const listenersClosed = Promise.all(servers.map(closeListener))
    await registry.closeAll()
    await listenersClosed
  }

  return {
    port,
    hosts,
    registry,
    close: () => {
      closing ??= close()
      return closing
    },
  }
}
