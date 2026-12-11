import type { LogEvent, Method, ProgressEvent } from './protocol.ts'
import { Buffer } from 'node:buffer'
import { connect } from 'node:net'
import { SidegresError } from '../errors.ts'
import { CONTROL_VERSION, encodeLine, eventSchema } from './protocol.ts'

export interface CallOptions {
  /** Gives up with `CONTROL_TIMEOUT` if no result arrives in time. */
  timeoutMs?: number
  instanceId?: string
  onProgress?: (event: Omit<ProgressEvent, 'event'>) => void
  onLog?: (event: Omit<LogEvent, 'event'>) => void
}

function errorCode(error: unknown) {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

const UNREACHABLE = new Set(['ENOENT', 'ECONNREFUSED', 'ENOTSOCK'])
/** The server went away mid-request (e.g. exiting after `shutdown`). */
const CLOSED = new Set(['ECONNRESET', 'EPIPE'])

/** Maps a socket error: unreachable or reset by an exiting server is `NOT_RUNNING`, anything else `CONTROL_INVALID`. */
export function connectionError(error: Error, path: string) {
  const code = errorCode(error) ?? ''
  if (UNREACHABLE.has(code)) {
    return new SidegresError('NOT_RUNNING', `No server is listening on ${path}`, {
      cause: error,
      details: { path },
    })
  }
  if (CLOSED.has(code)) {
    return new SidegresError('NOT_RUNNING', `The server closed the control connection: ${error.message}`, {
      cause: error,
      details: { path },
    })
  }
  return new SidegresError('CONTROL_INVALID', `Control connection failed: ${error.message}`, {
    cause: error,
    details: { path },
  })
}

/** Sends one request; resolves with the result data or throws `SidegresError` with the server's code. */
export function callControl(path: string, method: Method, params: unknown = null, options: CallOptions = {}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = connect(path)
    let buffer = Buffer.alloc(0)
    let settled = false

    const timer = options.timeoutMs === undefined
      ? null
      : setTimeout(() => {
          settle(() => reject(new SidegresError('CONTROL_TIMEOUT', `No answer to ${method} within ${options.timeoutMs} ms`, {
            details: { path, method },
          })))
        }, options.timeoutMs)

    function settle(outcome: () => void) {
      if (settled) {
        return
      }
      settled = true
      if (timer !== null) {
        clearTimeout(timer)
      }
      socket.destroy()
      outcome()
    }

    function onLine(line: string) {
      let raw: unknown
      try {
        raw = JSON.parse(line)
      }
      catch {
        settle(() => reject(new SidegresError('CONTROL_INVALID', 'server sent invalid JSON')))
        return
      }
      const parsed = eventSchema.safeParse(raw)
      if (!parsed.success) {
        settle(() => reject(new SidegresError('CONTROL_INVALID', 'server sent an unknown event', {
          details: { line },
        })))
        return
      }
      const event = parsed.data
      switch (event.event) {
        case 'progress': {
          const { event: _event, ...progress } = event
          options.onProgress?.(progress)
          break
        }
        case 'log': {
          const { event: _event, ...log } = event
          options.onLog?.(log)
          break
        }
        case 'result':
          settle(() => resolve(event.data))
          break
        case 'error':
          settle(() => reject(new SidegresError(event.code, event.message, event.details === undefined
            ? undefined
            : { details: event.details })))
          break
      }
    }

    socket.on('connect', () => {
      socket.write(encodeLine({
        v: CONTROL_VERSION,
        method,
        params,
        instanceId: options.instanceId,
      }))
    })
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      for (let newline = buffer.indexOf(0x0A); newline !== -1; newline = buffer.indexOf(0x0A)) {
        const line = buffer.subarray(0, newline).toString('utf8')
        buffer = buffer.subarray(newline + 1)
        onLine(line)
        if (settled) {
          return
        }
      }
    })
    socket.on('error', (error) => {
      settle(() => reject(connectionError(error, path)))
    })
    socket.on('close', () => {
      settle(() => reject(new SidegresError('NOT_RUNNING', 'The server closed the control connection without a result', {
        details: { path },
      })))
    })
  })
}
