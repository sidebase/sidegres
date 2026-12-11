import type { Socket } from 'node:net'
import type { Logger } from '../logger.ts'
import type { ControlEvent, ControlRequest, Method } from './protocol.ts'
import { Buffer } from 'node:buffer'
import { chmod, lstat, unlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import process from 'node:process'
import { dirname } from 'pathe'
import { reportAcceptErrors } from '../acceptErrors.ts'
import { adoptForeignError, asDiskFull, asPermissionDenied, SidegresError } from '../errors.ts'
import { ensurePrivateDir } from '../home/index.ts'
import { silentLogger } from '../logger.ts'
import { CONTROL_VERSION, encodeLine, isNamedPipe, MAX_REQUEST_BYTES, methodSchema, requestSchema, versionProbeSchema } from './protocol.ts'

export interface HandlerContext {
  progress: (phase: string, done?: number, total?: number, detail?: string) => void
  log: (level: 'info' | 'warn', message: string) => void
  /** Aborted when the control server starts closing; long handlers should stop. */
  signal: AbortSignal
  /** Aborted when the client closes its connection before the result (e.g. Ctrl+C in the CLI). */
  disconnected: AbortSignal
}

export interface ControlTimer {
  cancel: () => void
  unref: () => void
}

/** Structural subset of the database `Clock`, so tests can pass a fake clock. */
export interface ControlTimers {
  setTimeout: (callback: () => void, ms: number) => ControlTimer
}

const systemTimers: ControlTimers = {
  setTimeout: (callback, ms) => {
    const timeout = setTimeout(callback, ms)
    return {
      cancel: () => clearTimeout(timeout),
      unref: () => {
        timeout.unref()
      },
    }
  },
}

export const DEFAULT_CLOSE_GRACE_MS = 5000

/** `sun_path` limits including the terminating NUL: 104 on macOS and the BSDs, 108 on Linux. */
export function maxSocketPathBytes(platform: NodeJS.Platform = process.platform) {
  return platform === 'linux' || platform === 'android'
    ? 107
    : 103
}

function socketPathTooLong(path: string, cause?: unknown) {
  const bytes = Buffer.byteLength(path)
  return new SidegresError('SOCKET_PATH_TOO_LONG', `Control socket path too long (${bytes} bytes, limit ${maxSocketPathBytes()}): ${path}. Set TMPDIR to a shorter directory.`, {
    details: { path, bytes },
    ...(cause === undefined
      ? {}
      : { cause }),
  })
}

/** Parses its own `params`; throws `SidegresError` for expected failures. */
export type ControlHandler = (params: unknown, context: HandlerContext) => Promise<unknown>

export type ControlHandlers = Partial<Record<Method, ControlHandler>>

export interface ControlServerOptions {
  /** Unix socket (its directory must be private: created 0700 or checked) or Windows named pipe. */
  path: string
  instanceId?: string
  handlers: ControlHandlers
  /** How long `close()` waits for running handlers before cutting their connections. */
  closeGraceMs?: number
  timers?: ControlTimers
  logger?: Logger
}

export interface ControlServer {
  readonly path: string
  /** Stops accepting, lets running requests finish, removes the socket file. */
  close: () => Promise<void>
}

function errorCode(error: unknown) {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

function toErrorEvent(thrown: unknown): ControlEvent {
  const adopted = adoptForeignError(thrown)
  const error = asDiskFull(adopted) ?? asPermissionDenied(adopted) ?? adopted
  if (error instanceof SidegresError) {
    return error.details === undefined
      ? { event: 'error', code: error.code, message: error.message }
      : {
          event: 'error',
          code: error.code,
          message: error.message,
          details: error.details,
        }
  }
  return {
    event: 'error',
    code: 'INTERNAL_ERROR',
    message: error instanceof Error
      ? error.message
      : String(error),
  }
}

function invalid(message: string): ControlEvent {
  return { event: 'error', code: 'CONTROL_INVALID', message }
}

/** Removes a leftover socket file. Anything that is not a socket (e.g. planted by another user) is refused. */
async function removeStaleSocket(path: string) {
  try {
    const stats = await lstat(path)
    if (!stats.isSocket()) {
      throw new SidegresError('CONTROL_INVALID', `${path} exists and is not a socket; remove it`, {
        details: { path },
      })
    }
    await unlink(path)
  }
  catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      throw error
    }
  }
}

/** Ends the socket; resolves once the last event is flushed or the peer is gone. */
function endSocket(socket: Socket) {
  return new Promise<void>((resolve) => {
    if (socket.destroyed) {
      resolve()
      return
    }
    socket.once('close', () => resolve())
    socket.end(() => resolve())
  })
}

function parseRequest(line: string): ControlRequest | ControlEvent {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  }
  catch {
    return invalid('request is not valid JSON')
  }
  const probe = versionProbeSchema.safeParse(raw)
  if (!probe.success) {
    return invalid('request must be a JSON object')
  }
  if (probe.data.v !== CONTROL_VERSION) {
    return {
      event: 'error',
      code: 'CONTROL_VERSION',
      message: `control protocol version ${String(probe.data.v)} is not supported (server speaks ${CONTROL_VERSION}); use the same sidegres version as the running server`,
    }
  }
  const request = requestSchema.safeParse(raw)
  if (!request.success) {
    const method = methodSchema.safeParse(probe.data.method)
    return invalid(method.success
      ? 'invalid request'
      : `unknown method ${JSON.stringify(probe.data.method)}`)
  }
  return request.data
}

/** NDJSON control server: one request per connection, events back, last one `result` or `error`. */
export async function createControlServer(options: ControlServerOptions): Promise<ControlServer> {
  const { path, handlers } = options
  const timers = options.timers ?? systemTimers
  const closeGraceMs = options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS
  const logger = options.logger ?? silentLogger
  const abort = new AbortController()
  const pipe = isNamedPipe(path)
  const sockets = new Set<Socket>()
  const running = new Set<Promise<void>>()

  async function serve(socket: Socket, line: string) {
    function send(event: ControlEvent) {
      if (!socket.destroyed) {
        socket.write(encodeLine(event))
      }
    }
    const parsed = parseRequest(line)
    if ('event' in parsed) {
      send(parsed)
      return
    }
    if (parsed.instanceId !== undefined && parsed.instanceId !== options.instanceId) {
      send({ event: 'error', code: 'TARGET_MISMATCH', message: 'The server changed. Check the destination and retry the command.' })
      return
    }
    const handler = handlers[parsed.method]
    if (handler === undefined) {
      send(invalid(`method ${parsed.method} is not supported by the running server`))
      return
    }
    const disconnected = new AbortController()
    socket.once('close', () => disconnected.abort())
    try {
      const data = await handler(parsed.params, {
        progress: (phase, done, total, detail) => send({
          event: 'progress',
          phase,
          ...(done === undefined
            ? {}
            : { done }),
          ...(total === undefined
            ? {}
            : { total }),
          ...(detail === undefined
            ? {}
            : { detail }),
        }),
        log: (level, message) => send({ event: 'log', level, message }),
        signal: abort.signal,
        disconnected: disconnected.signal,
      })
      send({ event: 'result', data: data ?? null })
    }
    catch (error) {
      send(toErrorEvent(error))
    }
  }

  function onConnection(socket: Socket) {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    let buffer = Buffer.alloc(0)
    let started = false
    socket.on('data', (chunk: Buffer) => {
      if (started) {
        return
      }
      buffer = Buffer.concat([buffer, chunk])
      const newline = buffer.indexOf(0x0A)
      if ((newline === -1
        ? buffer.length
        : newline) > MAX_REQUEST_BYTES) {
        started = true
        socket.end(encodeLine(invalid('request too large')))
        return
      }
      if (newline === -1) {
        return
      }
      started = true
      const job = serve(socket, buffer.subarray(0, newline).toString('utf8'))
        .then(() => endSocket(socket))
        .finally(() => running.delete(job))
      running.add(job)
    })
  }

  if (!pipe && Buffer.byteLength(path) > maxSocketPathBytes()) {
    throw socketPathTooLong(path)
  }
  if (!pipe) {
    // Never listen where other users could connect before the chmod below.
    await ensurePrivateDir(dirname(path))
    await removeStaleSocket(path)
  }
  const server = createServer(onConnection)
  await new Promise<void>((resolve, reject) => {
    function onError(error: Error) {
      const code = errorCode(error)
      reject(code === 'EINVAL' || code === 'ENAMETOOLONG'
        ? socketPathTooLong(path, error)
        : error)
    }
    server.once('error', onError)
    server.listen({ path, readableAll: false, writableAll: false }, () => {
      server.off('error', onError)
      reportAcceptErrors(server, message => logger.error('Control socket could not accept a connection:', message))
      resolve()
    })
  })
  let closing: Promise<void> | null = null
  async function close() {
    abort.abort()
    const stopped = new Promise<void>(resolve => server.close(() => resolve()))
    if (running.size > 0) {
      const { promise: grace, resolve: endGrace } = Promise.withResolvers<void>()
      const timer = timers.setTimeout(endGrace, closeGraceMs)
      timer.unref()
      await Promise.race([
        Promise.allSettled([...running]),
        grace,
      ])
      timer.cancel()
    }
    for (const socket of sockets) {
      socket.destroy()
    }
    await stopped
    if (!pipe) {
      await unlink(path).catch((error: unknown) => {
        if (errorCode(error) !== 'ENOENT') {
          throw error
        }
      })
    }
  }

  if (!pipe) {
    try {
      await chmod(path, 0o600)
    }
    catch (error) {
      await close().catch(() => {})
      throw error
    }
  }

  return {
    path,
    close: () => {
      closing ??= close()
      return closing
    },
  }
}
