import { Buffer } from 'node:buffer'

/**
 * The parts of the Postgres wire protocol this server has to understand itself. Everything else is passed to PGlite as is.
 * https://www.postgresql.org/docs/current/protocol-message-formats.html
 */

export const SSL_REQUEST_CODE = 80877103
export const GSSENC_REQUEST_CODE = 80877104
export const CANCEL_REQUEST_CODE = 80877102
/** Postgres 18 speaks 3.0 to 3.2; this server answers in 3.0 only (4-byte cancel keys). */
export const PROTOCOL_MAJOR = 3
export const PROTOCOL_LATEST_MINOR = 0
/**
 * Longest message after startup, by type (length field, not counting the type byte). Like Postgres (1 GB), only messages
 * that carry SQL or data may be large; the rest stay small. A longer length is refused before any byte of the body is buffered.
 */
export const MAX_LARGE_MESSAGE_LENGTH = 1024 ** 3
export const MAX_SMALL_MESSAGE_LENGTH = 10_000
/** Same cap as Postgres: the startup packet arrives before any check, so it must stay small. */
export const MAX_STARTUP_PACKET_LENGTH = 10_000
/** Type byte + int32 length. */
export const MESSAGE_HEADER_LENGTH = 5

/** Messages sent by clients. */
export const FrontendMessageType = {
  Query: 'Q',
  Parse: 'P',
  Bind: 'B',
  Describe: 'D',
  Close: 'C',
  Execute: 'E',
  Flush: 'H',
  Sync: 'S',
  Terminate: 'X',
  CopyDone: 'c',
  CopyFail: 'f',
  FunctionCall: 'F',
} as const

/** Every message type a client may send after startup (protocol 3); any other is a protocol violation. */
const FRONTEND_TYPES = new Set([
  'Q',
  'P',
  'B',
  'D',
  'C',
  'E',
  'H',
  'S',
  'X',
  'd',
  'c',
  'f',
  'F',
])
/** Types that may be up to `MAX_LARGE_MESSAGE_LENGTH`: SQL, bind values, COPY data, function arguments. */
const LARGE_TYPES = new Set(['Q', 'P', 'B', 'd', 'F'])

/** The longest length a message of `type` may announce; `null` for a type no client sends. */
export function maxMessageLength(type: string): number | null {
  if (!FRONTEND_TYPES.has(type))
    return null
  return LARGE_TYPES.has(type)
    ? MAX_LARGE_MESSAGE_LENGTH
    : MAX_SMALL_MESSAGE_LENGTH
}

/** Messages sent by the server. Same letters as above mean something else here. */
export const BackendMessageType = {
  Authentication: 'R',
  ParameterStatus: 'S',
  BackendKeyData: 'K',
  ReadyForQuery: 'Z',
  CommandComplete: 'C',
  ErrorResponse: 'E',
  NoticeResponse: 'N',
  ParseComplete: '1',
  BindComplete: '2',
  CloseComplete: '3',
  EmptyQueryResponse: 'I',
  PortalSuspended: 's',
  RowDescription: 'T',
  DataRow: 'D',
  ParameterDescription: 't',
  NegotiateProtocolVersion: 'v',
  NotificationResponse: 'A',
} as const

type BackendMessageTypeCode = typeof BackendMessageType[keyof typeof BackendMessageType]

/** Reported with every ReadyForQuery. */
export const TransactionStatus = {
  Idle: 'I',
  InTransaction: 'T',
  FailedTransaction: 'E',
} as const
export type TransactionStatusCode = typeof TransactionStatus[keyof typeof TransactionStatus]

/** First byte of Describe and Close: what the name refers to. */
export const TARGET_STATEMENT = 'S'

const SSL_NOT_SUPPORTED = 'N'
const GENERIC_ERROR_SQLSTATE = 'XX000'

export function int16(value: number) {
  const buf = Buffer.alloc(2)
  buf.writeInt16BE(value)
  return buf
}

export function int32(value: number) {
  const buf = Buffer.alloc(4)
  buf.writeInt32BE(value)
  return buf
}

export function cstr(value: string) {
  return Buffer.from(`${value}\0`)
}

/** Reads a null-terminated string at `offset`; returns the value and the offset after the terminator. */
export function readCstr(buf: Buffer, offset: number) {
  const end = buf.indexOf(0, offset)
  return {
    value: buf.toString('utf8', offset, end),
    next: end + 1,
  }
}

export function message(type: string, ...parts: Buffer[]) {
  const body = Buffer.concat(parts)
  return Buffer.concat([
    Buffer.from(type),
    int32(body.length + 4),
    body,
  ])
}

export function simpleQuery(sql: string) {
  return message(FrontendMessageType.Query, cstr(sql))
}

export function sync() {
  return message(FrontendMessageType.Sync)
}

export function closeStatement(name: string) {
  return message(FrontendMessageType.Close, Buffer.from(TARGET_STATEMENT), cstr(name))
}

export function sslNotSupported() {
  return Buffer.from(SSL_NOT_SUPPORTED)
}

export function authenticationOk() {
  return message(BackendMessageType.Authentication, int32(0))
}

export function parameterStatus(name: string, value: string) {
  return message(BackendMessageType.ParameterStatus, cstr(name), cstr(value))
}

/** The newest minor version the server speaks and the `_pq_.` startup options it does not know. */
export function negotiateProtocolVersion(latestMinor: number, unsupportedOptions: string[]) {
  return message(BackendMessageType.NegotiateProtocolVersion, int32((PROTOCOL_MAJOR << 16) | latestMinor), int32(unsupportedOptions.length), ...unsupportedOptions.map(cstr))
}

/** `secretKey`: 4 bytes, the key a CancelRequest has to repeat. */
export function backendKeyData(processId: number, secretKey: Buffer) {
  return message(BackendMessageType.BackendKeyData, int32(processId), secretKey)
}

export function commandComplete(tag: string) {
  return message(BackendMessageType.CommandComplete, cstr(tag))
}

export function readyForQuery(status: TransactionStatusCode) {
  return message(BackendMessageType.ReadyForQuery, Buffer.from(status))
}

export interface ErrorResponseOptions {
  severity?: 'ERROR' | 'FATAL'
  /** SQLSTATE. */
  code?: string
  hint?: string
}

export function noticeResponse(text: string) {
  return message(
    BackendMessageType.NoticeResponse,
    cstr('SNOTICE'),
    cstr('VNOTICE'),
    cstr('C00000'),
    cstr(`M${text}`),
    Buffer.from([0]),
  )
}

export function errorResponse(text: string, options: ErrorResponseOptions = {}) {
  const severity = options.severity ?? 'ERROR'
  return message(
    BackendMessageType.ErrorResponse,
    cstr(`S${severity}`),
    cstr(`C${options.code ?? GENERIC_ERROR_SQLSTATE}`),
    cstr(`M${text}`),
    ...(options.hint === undefined
      ? []
      : [
          cstr(`H${options.hint}`),
        ]),
    Buffer.from([0]),
  )
}

type FrontendMessageTypeCode = typeof FrontendMessageType[keyof typeof FrontendMessageType]
type NamedMessageType = typeof FrontendMessageType['Parse' | 'Bind' | 'Describe' | 'Close' | 'Execute']

/** A message type this server only passes through. */
export const OTHER_MESSAGE_TYPE = 'other'

interface RawMessage {
  raw: Buffer
  body: Buffer
}

/** `statement` and `portal` are empty for the unnamed one. `rest`: the body after the names. */
export type FrontendMessage = RawMessage & (
  | { type: typeof FrontendMessageType.Query, sql: string }
  | { type: typeof FrontendMessageType.Parse, statement: string, sql: string, rest: Buffer }
  | { type: typeof FrontendMessageType.Bind, portal: string, statement: string, rest: Buffer }
  /** `target`: one byte, the name is a statement (`TARGET_STATEMENT`) or a portal. */
  | { type: typeof FrontendMessageType.Describe | typeof FrontendMessageType.Close, target: string, name: string, rest: Buffer }
  | { type: typeof FrontendMessageType.Execute, portal: string, rest: Buffer }
  | { type: Exclude<FrontendMessageTypeCode, NamedMessageType | typeof FrontendMessageType.Query> | typeof OTHER_MESSAGE_TYPE }
)

export function parseFrontendMessage(raw: Buffer): FrontendMessage {
  const char = String.fromCharCode(raw[0] ?? 0)
  const type = Object.values(FrontendMessageType).find(code => code === char) ?? OTHER_MESSAGE_TYPE
  const body = raw.subarray(MESSAGE_HEADER_LENGTH)
  if (type === FrontendMessageType.Query) {
    return {
      type,
      raw,
      body,
      sql: readCstr(body, 0).value,
    }
  }
  if (type === FrontendMessageType.Parse) {
    const statement = readCstr(body, 0)
    return {
      type,
      raw,
      body,
      statement: statement.value,
      sql: readCstr(body, statement.next).value,
      rest: body.subarray(statement.next),
    }
  }
  if (type === FrontendMessageType.Bind) {
    const portal = readCstr(body, 0)
    const statement = readCstr(body, portal.next)
    return {
      type,
      raw,
      body,
      portal: portal.value,
      statement: statement.value,
      rest: body.subarray(statement.next),
    }
  }
  if (type === FrontendMessageType.Describe || type === FrontendMessageType.Close) {
    const name = readCstr(body, 1)
    return {
      type,
      raw,
      body,
      target: body.toString('latin1', 0, 1),
      name: name.value,
      rest: body.subarray(name.next),
    }
  }
  if (type === FrontendMessageType.Execute) {
    const portal = readCstr(body, 0)
    return {
      type,
      raw,
      body,
      portal: portal.value,
      rest: body.subarray(portal.next),
    }
  }
  return { type, raw, body }
}

const BATCH_ENDING_TYPES = new Set<string>([
  FrontendMessageType.Sync,
  FrontendMessageType.Query,
  FrontendMessageType.CopyDone,
  FrontendMessageType.CopyFail,
  FrontendMessageType.FunctionCall,
])

/** After these the client expects ReadyForQuery. */
export function endsBatch(msg: FrontendMessage) {
  return BATCH_ENDING_TYPES.has(msg.type)
}

function toTransactionStatus(byte: number): TransactionStatusCode | null {
  const char = String.fromCharCode(byte)
  return Object.values(TransactionStatus).find(status => status === char) ?? null
}

const READY_FOR_QUERY_BYTE = BackendMessageType.ReadyForQuery.charCodeAt(0)
const ERROR_RESPONSE_BYTE = BackendMessageType.ErrorResponse.charCodeAt(0)
/** Length field of ReadyForQuery: int32 + status byte. */
const READY_FOR_QUERY_LENGTH = 5
/** Whole message: type byte + length field + status byte. */
const READY_FOR_QUERY_SIZE = 1 + READY_FOR_QUERY_LENGTH

export function hasBackendMessage(response: Uint8Array, type: BackendMessageTypeCode) {
  const buf = Buffer.isBuffer(response)
    ? response
    : Buffer.from(response.buffer, response.byteOffset, response.byteLength)
  const target = type.charCodeAt(0)
  for (let at = 0; at + MESSAGE_HEADER_LENGTH <= buf.length;) {
    const length = buf.readInt32BE(at + 1)
    if (length < 4 || at + 1 + length > buf.length) {
      return false
    }
    if (buf[at] === target) {
      return true
    }
    at += 1 + length
  }
  return false
}

const COMMAND_COMPLETE_BYTE = BackendMessageType.CommandComplete.charCodeAt(0)

/** Tags of the CommandCompletes in `response`, in order. */
export function commandTags(response: Buffer): string[] {
  const tags: string[] = []
  for (let at = 0; at + MESSAGE_HEADER_LENGTH <= response.length;) {
    const length = response.readInt32BE(at + 1)
    const end = at + 1 + length
    if (length < 4 || end > response.length) {
      break
    }
    if (response[at] === COMMAND_COMPLETE_BYTE) {
      tags.push(response.toString('utf8', at + MESSAGE_HEADER_LENGTH, Math.max(at + MESSAGE_HEADER_LENGTH, end - 1)))
    }
    at = end
  }
  return tags
}

const NOTIFICATION_RESPONSE_BYTE = BackendMessageType.NotificationResponse.charCodeAt(0)

/**
 * Drops the NotificationResponses whose channel `keep` rejects and names `processId` as the sender of the rest.
 * Returns `response` itself when it has none.
 */
export function filterNotifications(response: Buffer, keep: (channel: string) => boolean, processId: number): Buffer {
  if (!hasBackendMessage(response, BackendMessageType.NotificationResponse)) {
    return response
  }
  const parts: Buffer[] = []
  let at = 0
  while (at + MESSAGE_HEADER_LENGTH <= response.length) {
    const length = response.readInt32BE(at + 1)
    const end = at + 1 + length
    if (length < 4 || end > response.length) {
      break
    }
    if (response[at] !== NOTIFICATION_RESPONSE_BYTE) {
      parts.push(response.subarray(at, end))
    }
    else {
      const channelStart = at + MESSAGE_HEADER_LENGTH + 4
      const channelEnd = response.indexOf(0, channelStart)
      if (channelEnd >= 0 && channelEnd < end && keep(response.toString('utf8', channelStart, channelEnd))) {
        const frame = Buffer.from(response.subarray(at, end))
        frame.writeInt32BE(processId, MESSAGE_HEADER_LENGTH)
        parts.push(frame)
      }
    }
    at = end
  }
  parts.push(response.subarray(at))
  return Buffer.concat(parts)
}

/** SQLSTATE and message of the first ErrorResponse in `response`. */
export function readErrorFields(response: Uint8Array): { code: string, message: string } | null {
  const buf = Buffer.from(response.buffer, response.byteOffset, response.byteLength)
  for (let at = 0; at + MESSAGE_HEADER_LENGTH <= buf.length;) {
    const length = buf.readInt32BE(at + 1)
    const end = at + 1 + length
    if (length < 4 || end > buf.length)
      return null
    if (buf[at] === ERROR_RESPONSE_BYTE) {
      const fields = new Map<string, string>()
      let field = at + MESSAGE_HEADER_LENGTH
      while (field < end && buf[field] !== 0) {
        const nul = buf.indexOf(0, field + 1)
        if (nul < 0 || nul >= end)
          break
        fields.set(String.fromCharCode(buf[field] ?? 0), buf.toString('utf8', field + 1, nul))
        field = nul + 1
      }
      return { code: fields.get('C') ?? '', message: fields.get('M') ?? '' }
    }
    at = end
  }
  return null
}

export function hasErrorResponse(response: Buffer) {
  return hasBackendMessage(response, BackendMessageType.ErrorResponse)
}

/** Type byte of the last whole message, or `null` for none or a cut message. */
export function lastBackendMessageType(response: Buffer): number | null {
  let last: number | null = null
  for (let at = 0; at + MESSAGE_HEADER_LENGTH <= response.length;) {
    const length = response.readInt32BE(at + 1)
    if (length < 4 || at + 1 + length > response.length) {
      return null
    }
    last = response[at] ?? null
    at += 1 + length
  }
  return last
}

/** Drops a final ReadyForQuery. */
export function withoutReadyForQuery(response: Buffer) {
  const start = response.length - READY_FOR_QUERY_SIZE
  return start >= 0 && response[start] === READY_FOR_QUERY_BYTE && response.readInt32BE(start + 1) === READY_FOR_QUERY_LENGTH
    ? response.subarray(0, start)
    : response
}

/** Returns the last ReadyForQuery status, or `null` for incomplete responses and rejected errors. */
export function readFinalStatus(response: Uint8Array, options?: { rejectErrors: boolean }): TransactionStatusCode | null {
  const buf = Buffer.from(response.buffer, response.byteOffset, response.byteLength)
  let status: TransactionStatusCode | null = null
  let offset = 0
  while (offset + MESSAGE_HEADER_LENGTH <= buf.length) {
    const length = buf.readInt32BE(offset + 1)
    const end = offset + 1 + length
    if (length < 4 || end > buf.length || (options?.rejectErrors && buf[offset] === ERROR_RESPONSE_BYTE)) {
      return null
    }
    if (buf[offset] === READY_FOR_QUERY_BYTE && length === READY_FOR_QUERY_LENGTH) {
      status = toTransactionStatus(buf.readUInt8(offset + MESSAGE_HEADER_LENGTH)) ?? status
    }
    offset = end
  }
  return offset === buf.length
    ? status
    : null
}

/** Overwrites the status of the trailing ReadyForQuery message of a backend response. */
export function overwriteFinalStatus(response: Buffer, status: TransactionStatusCode) {
  const start = response.length - READY_FOR_QUERY_SIZE
  if (start >= 0 && response[start] === READY_FOR_QUERY_BYTE) {
    response[response.length - 1] = status.charCodeAt(0)
  }
}

/** The values of every DataRow of a response, in order; null for a malformed response. */
export function dataRows(response: Uint8Array): Array<Array<Buffer | null>> | null {
  const buf = Buffer.from(response.buffer, response.byteOffset, response.byteLength)
  const rows: Array<Array<Buffer | null>> = []
  for (let at = 0; at + 5 <= buf.length;) {
    const length = buf.readInt32BE(at + 1)
    const end = at + 1 + length
    if (length < 4 || end > buf.length)
      return null
    if (buf[at] === BackendMessageType.DataRow.charCodeAt(0)) {
      if (length < 6)
        return null
      const values: Array<Buffer | null> = []
      let field = at + 7
      for (let column = buf.readInt16BE(at + 5); column > 0; column--) {
        if (field + 4 > end)
          return null
        const size = buf.readInt32BE(field)
        field += 4
        if (field + Math.max(size, 0) > end)
          return null
        values.push(size < 0
          ? null
          : buf.subarray(field, field + size))
        field += Math.max(size, 0)
      }
      rows.push(values)
    }
    at = end
  }
  return rows
}
