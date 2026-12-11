import { Buffer } from 'node:buffer'
import net from 'node:net'
import { BackendMessageType, cstr, FrontendMessageType, int32, message, MESSAGE_HEADER_LENGTH, simpleQuery } from '../../src/protocol/index.ts'

/**
 * Minimal raw Postgres wire-protocol client: the things that matter here (several connections sharing one PGlite session)
 * are below what an ORM exposes.
 */

export interface Result {
  rows: Array<Array<string | null>>
  errors: string[]
  /** One of `TransactionStatus`. */
  status: string
}

const DATA_ROW = 'D'
export const PROTOCOL_VERSION_3 = 196608

export function int16(value: number) {
  const buf = Buffer.alloc(2)
  buf.writeInt16BE(value)
  return buf
}

export function parse(name: string, sql: string) {
  return message(FrontendMessageType.Parse, cstr(name), cstr(sql), int16(0))
}

/** Bind + Execute of a prepared statement without parameters, using the unnamed portal. */
export function bindAndExecute(statement: string) {
  return Buffer.concat([
    message(FrontendMessageType.Bind, cstr(''), cstr(statement), int16(0), int16(0), int16(0)),
    message(FrontendMessageType.Execute, cstr(''), int32(0)),
  ])
}

/** FunctionCall with text arguments and a text result, as libpq's `lo_*` functions send it. */
export function functionCall(oid: number, args: string[]) {
  return message(
    FrontendMessageType.FunctionCall,
    int32(oid),
    int16(1),
    int16(0),
    int16(args.length),
    ...args.flatMap(arg => [
      int32(Buffer.byteLength(arg)),
      Buffer.from(arg),
    ]),
    int16(0),
  )
}

export function startupPacket(database: string, applicationName: string, params: Readonly<Record<string, string>> = {}) {
  const body = Buffer.concat([
    int32(PROTOCOL_VERSION_3),
    cstr('user'),
    cstr('postgres'),
    cstr('database'),
    cstr(database),
    cstr('application_name'),
    cstr(applicationName),
    ...Object.entries(params).flatMap(([name, value]) => [
      cstr(name),
      cstr(value),
    ]),
    Buffer.from([0]),
  ])
  return Buffer.concat([
    int32(body.length + 4),
    body,
  ])
}

function readDataRow(body: Buffer) {
  const row: Array<string | null> = []
  let offset = 2
  for (let i = 0; i < body.readInt16BE(0); i++) {
    const length = body.readInt32BE(offset)
    offset += 4
    if (length < 0) {
      row.push(null)
      continue
    }
    row.push(body.toString('utf8', offset, offset + length))
    offset += length
  }
  return row
}

function errorFields(body: Buffer) {
  return body.toString('utf8').split('\0')
}

function readErrorMessage(body: Buffer) {
  return errorFields(body).find(field => field.startsWith('M'))?.slice(1) ?? 'unknown error'
}

export class WireClient {
  readonly socket: net.Socket
  /** Backend process id from BackendKeyData: the server's connection id. */
  processId = 0
  /** Secret key from BackendKeyData. */
  secretKey: number | null = null
  /** ParameterStatus values received, by name. */
  readonly parameters: Record<string, string> = {}
  /** Type bytes of every backend message received, in order. */
  readonly received: string[] = []
  /** Every error message received, also those not followed by ReadyForQuery (FATAL). */
  readonly errors: string[] = []
  /** SQLSTATE of every FATAL error received. */
  readonly fatalCodes: string[] = []
  /** SQLSTATE of every error received. */
  readonly errorCodes: string[] = []
  /** Every NotificationResponse received. */
  readonly notifications: Array<{ processId: number, channel: string, payload: string }> = []
  /** Tag of every CommandComplete received, e.g. `BEGIN`, `INSERT 0 1`. */
  readonly commandTags: string[] = []
  private buffer = Buffer.alloc(0)
  private current: Result = { rows: [], errors: [], status: '' }
  private readonly results: Result[] = []
  private readonly waiters: Array<(result: Result) => void> = []

  private constructor(socket: net.Socket) {
    this.socket = socket
    socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk])
      this.readMessages()
    })
    socket.on('error', () => {})
  }

  static async connect(port: number, database = 'postgres', applicationName = 'spec', params: Readonly<Record<string, string>> = {}) {
    const client = await WireClient.open(port, database, applicationName, params)
    await client.nextResult()
    return client
  }

  /** Sends the startup packet without waiting for the answer (a refused startup never gets ReadyForQuery). */
  static async open(port: number, database = 'postgres', applicationName = 'spec', params: Readonly<Record<string, string>> = {}) {
    const socket = net.connect({ port, host: '127.0.0.1' })
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    const client = new WireClient(socket)
    socket.write(startupPacket(database, applicationName, params))
    return client
  }

  private readMessages() {
    while (this.buffer.length >= MESSAGE_HEADER_LENGTH) {
      const length = this.buffer.readInt32BE(1)
      if (this.buffer.length < length + 1) {
        return
      }
      const type = this.buffer.toString('latin1', 0, 1)
      const body = this.buffer.subarray(MESSAGE_HEADER_LENGTH, length + 1)
      this.buffer = this.buffer.subarray(length + 1)
      this.received.push(type)
      if (type === BackendMessageType.BackendKeyData) {
        this.processId = body.readInt32BE(0)
        this.secretKey = body.readInt32BE(4)
      }
      else if (type === BackendMessageType.ParameterStatus) {
        const [name = '', value = ''] = body.toString('utf8').split('\0')
        this.parameters[name] = value
      }
      else if (type === BackendMessageType.CommandComplete) {
        this.commandTags.push(body.toString('utf8').replace(/\0$/, ''))
      }
      else if (type === BackendMessageType.NotificationResponse) {
        const [channel = '', payload = ''] = body.toString('utf8', 4).split('\0')
        this.notifications.push({
          processId: body.readInt32BE(0),
          channel,
          payload,
        })
      }
      else if (type === DATA_ROW) {
        this.current.rows.push(readDataRow(body))
      }
      else if (type === BackendMessageType.ErrorResponse) {
        const fields = errorFields(body)
        this.current.errors.push(readErrorMessage(body))
        this.errors.push(readErrorMessage(body))
        const code = fields.find(field => field.startsWith('C'))?.slice(1) ?? ''
        this.errorCodes.push(code)
        if (fields.includes('SFATAL')) {
          this.fatalCodes.push(code)
        }
      }
      else if (type === BackendMessageType.ReadyForQuery) {
        this.current.status = body.toString('utf8')
        const waiter = this.waiters.shift()
        if (waiter) {
          waiter(this.current)
        }
        else {
          this.results.push(this.current)
        }
        this.current = { rows: [], errors: [], status: '' }
      }
    }
  }

  /** Resolves with everything received up to the next ReadyForQuery. */
  nextResult(): Promise<Result> {
    const result = this.results.shift()
    if (result) {
      return Promise.resolve(result)
    }
    return new Promise(resolve => this.waiters.push(resolve))
  }

  send(data: Buffer) {
    this.socket.write(data)
    return this.nextResult()
  }

  query(sql: string) {
    return this.send(simpleQuery(sql))
  }

  /** Writes and waits until the bytes are handed to the operating system. */
  writeFlushed(data: Buffer) {
    return new Promise<void>((resolve, reject) => {
      this.socket.write(data, error => (error
        ? reject(error)
        : resolve()))
    })
  }

  close() {
    this.socket.destroy()
  }
}

/** Tracks whether a promise has settled, without awaiting it. */
export function track<T>(promise: Promise<T>) {
  const state = { settled: false }
  promise.then(() => {
    state.settled = true
  }, () => {
    state.settled = true
  })
  return state
}
