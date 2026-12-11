import type { FrontendMessage } from '../../../src/protocol/index.ts'
import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import {
  authenticationOk,
  backendKeyData,
  BackendMessageType,
  closeStatement,
  commandComplete,
  commandTags,
  cstr,
  dataRows,
  endsBatch,
  errorResponse,
  filterNotifications,
  FrontendMessageType,
  hasBackendMessage,
  int32,
  message,
  OTHER_MESSAGE_TYPE,
  overwriteFinalStatus,
  parameterStatus,
  parseFrontendMessage,
  readCstr,
  readFinalStatus,
  readyForQuery,
  simpleQuery,
  sslNotSupported,
  sync,
  TARGET_STATEMENT,
  TransactionStatus,
} from '../../../src/protocol/index.ts'

const PORTAL_TARGET = 'P'
const bindParams = Buffer.concat([
  Buffer.from([0, 0, 0, 0, 0, 0]),
])
const parseParams = Buffer.from([0, 0])

function parseAs<T extends FrontendMessage['type']>(raw: Buffer, type: T): FrontendMessage & { type: T } {
  const parsed = parseFrontendMessage(raw)
  if (!isType(parsed, type))
    throw new Error(`expected ${type}, got ${parsed.type}`)
  return parsed
}

function isType<T extends FrontendMessage['type']>(msg: FrontendMessage, type: T): msg is FrontendMessage & { type: T } {
  return msg.type === type
}

describe('builders', () => {
  it('frames a message as type byte, int32 length including itself, body', () => {
    expect(message('Q', cstr('x'))).toEqual(Buffer.from([0x51, 0, 0, 0, 6, 0x78, 0]))
    expect(sync()).toEqual(Buffer.from([0x53, 0, 0, 0, 4]))
  })

  it('builds the backend messages of a startup', () => {
    expect(sslNotSupported()).toEqual(Buffer.from('N'))
    expect(authenticationOk()).toEqual(Buffer.concat([
      Buffer.from('R'),
      int32(8),
      int32(0),
    ]))
    expect(parameterStatus('a', 'b')).toEqual(Buffer.concat([
      Buffer.from('S'),
      int32(8),
      cstr('a'),
      cstr('b'),
    ]))
    expect(backendKeyData(7, int32(42))).toEqual(Buffer.concat([
      Buffer.from('K'),
      int32(12),
      int32(7),
      int32(42),
    ]))
    expect(readyForQuery(TransactionStatus.Idle)).toEqual(Buffer.concat([
      Buffer.from('Z'),
      int32(5),
      Buffer.from('I'),
    ]))
  })

  it('builds CommandComplete, ErrorResponse and Close statement', () => {
    expect(commandComplete('BEGIN')).toEqual(Buffer.concat([
      Buffer.from('C'),
      int32(10),
      cstr('BEGIN'),
    ]))
    const error = errorResponse('boom')
    expect(error.toString('latin1', 0, 1)).toBe('E')
    expect(error.subarray(5).toString('utf8')).toBe('SERROR\0CXX000\0Mboom\0\0')
    expect(closeStatement('s1')).toEqual(Buffer.concat([
      Buffer.from('C'),
      int32(8),
      Buffer.from(TARGET_STATEMENT),
      cstr('s1'),
    ]))
  })

  it('reads a null-terminated string and the offset after it', () => {
    expect(readCstr(Buffer.from('ab\0cd\0'), 3)).toEqual({ value: 'cd', next: 6 })
  })
})

describe('parseFrontendMessage', () => {
  it('parses Query', () => {
    expect(parseAs(simpleQuery('SELECT 1'), FrontendMessageType.Query).sql).toBe('SELECT 1')
  })

  it('parses Parse with statement name, SQL and the rest', () => {
    const parsed = parseAs(message('P', cstr('s1'), cstr('SELECT $1'), parseParams), FrontendMessageType.Parse)
    expect(parsed.statement).toBe('s1')
    expect(parsed.sql).toBe('SELECT $1')
    expect(parsed.rest).toEqual(Buffer.concat([
      cstr('SELECT $1'),
      parseParams,
    ]))
  })

  it('parses an unnamed Parse', () => {
    expect(parseAs(message('P', cstr(''), cstr('SELECT 1'), parseParams), FrontendMessageType.Parse).statement).toBe('')
  })

  it('parses Bind with portal, statement and the rest', () => {
    const parsed = parseAs(message('B', cstr('p1'), cstr('s1'), bindParams), FrontendMessageType.Bind)
    expect(parsed.portal).toBe('p1')
    expect(parsed.statement).toBe('s1')
    expect(parsed.rest).toEqual(bindParams)
  })

  it('parses Describe of a statement and of a portal', () => {
    const statement = parseAs(message('D', Buffer.from(TARGET_STATEMENT), cstr('s1')), FrontendMessageType.Describe)
    expect(statement).toMatchObject({ target: TARGET_STATEMENT, name: 's1' })
    expect(statement.rest).toEqual(Buffer.alloc(0))
    const portal = parseAs(message('D', Buffer.from(PORTAL_TARGET), cstr('')), FrontendMessageType.Describe)
    expect(portal).toMatchObject({ target: PORTAL_TARGET, name: '' })
  })

  it('parses Close', () => {
    expect(parseAs(closeStatement('s2'), FrontendMessageType.Close)).toMatchObject({ target: TARGET_STATEMENT, name: 's2' })
  })

  it('parses Execute with portal and row limit', () => {
    const parsed = parseAs(message('E', cstr('p1'), int32(0)), FrontendMessageType.Execute)
    expect(parsed.portal).toBe('p1')
    expect(parsed.rest).toEqual(int32(0))
  })

  it.each([
    ['Flush', FrontendMessageType.Flush],
    ['Sync', FrontendMessageType.Sync],
    ['Terminate', FrontendMessageType.Terminate],
    ['CopyDone', FrontendMessageType.CopyDone],
  ] as const)('parses %s without fields', (_, type) => {
    const raw = message(type)
    expect(parseFrontendMessage(raw)).toEqual({
      type,
      raw,
      body: Buffer.alloc(0),
    })
  })

  it('parses CopyFail and keeps its body', () => {
    const raw = message('f', cstr('aborted'))
    expect(parseFrontendMessage(raw)).toEqual({
      type: FrontendMessageType.CopyFail,
      raw,
      body: cstr('aborted'),
    })
  })

  it('maps unknown types to other', () => {
    const raw = message('d', Buffer.from('copy data'))
    expect(parseFrontendMessage(raw)).toEqual({
      type: OTHER_MESSAGE_TYPE,
      raw,
      body: Buffer.from('copy data'),
    })
  })
})

describe('endsBatch', () => {
  it('is true for Sync, Query, CopyDone and CopyFail only', () => {
    const ending = [
      sync(),
      simpleQuery('SELECT 1'),
      message('c'),
      message('f', cstr('x')),
    ]
    const notEnding = [
      message('P', cstr(''), cstr('SELECT 1'), parseParams),
      message('B', cstr(''), cstr(''), bindParams),
      message('D', Buffer.from(TARGET_STATEMENT), cstr('')),
      message('E', cstr(''), int32(0)),
      message('H'),
      closeStatement(''),
      message('X'),
      message('d'),
    ]
    expect(ending.map(raw => endsBatch(parseFrontendMessage(raw)))).toEqual([true, true, true, true])
    expect(notEnding.every(raw => !endsBatch(parseFrontendMessage(raw)))).toBe(true)
  })
})

describe('hasBackendMessage', () => {
  const type = BackendMessageType.BindComplete

  it('finds a payload-free completion after a notice', () => {
    const response = Buffer.concat([
      message('N', cstr('Mnotice')),
      message(type),
    ])
    expect(hasBackendMessage(response, type)).toBe(true)
  })

  it('skips completion bytes inside a different frame', () => {
    expect(hasBackendMessage(message('N', message(type)), type)).toBe(false)
  })

  it('scans only the bytes in the supplied view', () => {
    const completion = message(type)
    const notice = message('N', cstr('Mnotice'))
    const response = new Uint8Array(Buffer.concat([completion, notice, completion]))
    expect(hasBackendMessage(response.subarray(completion.length, -completion.length), type)).toBe(false)
    expect(hasBackendMessage(response.subarray(completion.length + notice.length), type)).toBe(true)
  })

  it('stops on an invalid length or a truncated frame', () => {
    const prefixed = (frame: Buffer) => Buffer.concat([
      message('N'),
      frame,
    ])
    const typeByte = type.charCodeAt(0)
    expect(hasBackendMessage(prefixed(Buffer.from([typeByte, 0, 0, 0, 3])), type)).toBe(false)
    expect(hasBackendMessage(prefixed(Buffer.from([typeByte, 0, 0, 0, 5])), type)).toBe(false)
    expect(hasBackendMessage(prefixed(message(type).subarray(0, -1)), type)).toBe(false)
  })
})

describe('readyForQuery status', () => {
  it('returns null when no ReadyForQuery is present', () => {
    expect(readFinalStatus(sync())).toBeNull()
    expect(readFinalStatus(new Uint8Array())).toBeNull()
  })

  it('returns the status of the last ReadyForQuery among other messages', () => {
    const response = Buffer.concat([
      readyForQuery(TransactionStatus.InTransaction),
      commandComplete('INSERT 0 1'),
      readyForQuery(TransactionStatus.FailedTransaction),
      parameterStatus('a', 'b'),
    ])
    expect(readFinalStatus(response)).toBe(TransactionStatus.FailedTransaction)
  })

  it('reads a response given as a view into a larger buffer', () => {
    const backing = Buffer.concat([
      Buffer.from('xxxx'),
      readyForQuery(TransactionStatus.InTransaction),
    ])
    const view = new Uint8Array(backing.buffer, backing.byteOffset + 4, backing.length - 4)
    expect(readFinalStatus(view)).toBe(TransactionStatus.InTransaction)
  })

  it('rejects an error in a complete response when requested', () => {
    const response = Buffer.concat([
      errorResponse('failed'),
      readyForQuery(TransactionStatus.Idle),
    ])
    expect(readFinalStatus(response)).toBe(TransactionStatus.Idle)
    expect(readFinalStatus(response, { rejectErrors: true })).toBeNull()
  })

  it.each([
    Buffer.from([69, 255, 255, 255, 255]),
    Buffer.from([69, 0, 0, 0, 3]),
    Buffer.from([67, 0, 0, 0, 6, 88]),
    Buffer.from([69]),
  ])('rejects malformed or truncated trailing frames', (tail) => {
    const response = Buffer.concat([
      readyForQuery(TransactionStatus.Idle),
      tail,
    ])
    expect(readFinalStatus(response)).toBeNull()
  })

  it('ignores a ReadyForQuery with an unknown status byte', () => {
    const response = Buffer.concat([
      readyForQuery(TransactionStatus.Idle),
      message('Z', Buffer.from('?')),
    ])
    expect(readFinalStatus(response)).toBe(TransactionStatus.Idle)
  })

  it('reads a response ending in a valid frame with no payload', () => {
    const response = Buffer.concat([
      readyForQuery(TransactionStatus.Idle),
      message('I'),
    ])
    expect(readFinalStatus(response)).toBe(TransactionStatus.Idle)
  })

  it('ignores a ReadyForQuery of the wrong size and status bytes inside other frames', () => {
    const response = Buffer.concat([
      readyForQuery(TransactionStatus.Idle),
      message('Z', Buffer.from('T?')),
      message('d', Buffer.from('E')),
    ])
    expect(readFinalStatus(response, { rejectErrors: true })).toBe(TransactionStatus.Idle)
  })

  it('overwrites the status in a standalone ReadyForQuery', () => {
    const response = readyForQuery(TransactionStatus.FailedTransaction)
    overwriteFinalStatus(response, TransactionStatus.Idle)
    expect(readFinalStatus(response)).toBe(TransactionStatus.Idle)
  })

  it('overwrites the status of a trailing ReadyForQuery', () => {
    const response = Buffer.concat([
      readyForQuery(TransactionStatus.InTransaction),
      readyForQuery(TransactionStatus.FailedTransaction),
    ])
    overwriteFinalStatus(response, TransactionStatus.Idle)
    expect(readFinalStatus(response)).toBe(TransactionStatus.Idle)
  })

  it('leaves a response without trailing ReadyForQuery unchanged', () => {
    const response = Buffer.concat([
      readyForQuery(TransactionStatus.InTransaction),
      commandComplete('SELECT 1'),
    ])
    const before = Buffer.from(response)
    overwriteFinalStatus(response, TransactionStatus.Idle)
    expect(response).toEqual(before)
  })
})

describe('errorResponse options', () => {
  it('builds a FATAL error with a given SQLSTATE', () => {
    const error = errorResponse('terminating connection due to administrator command', { severity: 'FATAL', code: '57P01' })
    expect(error.subarray(5).toString('utf8')).toBe('SFATAL\0C57P01\0Mterminating connection due to administrator command\0\0')
  })
})

describe('dataRows', () => {
  it('reads every data row in order, and rejects a malformed one', () => {
    const row = message(BackendMessageType.DataRow, Buffer.from([0, 2]), int32(2), Buffer.from('42'), int32(-1))
    const other = message(BackendMessageType.DataRow, Buffer.from([0, 2]), int32(1), Buffer.from('7'), int32(1), Buffer.from('8'))
    expect(dataRows(Buffer.concat([
      row,
      other,
      commandComplete('SELECT 2'),
    ]))?.map(values => values.map(value => value?.toString() ?? null))).toEqual([
      ['42', null],
      ['7', '8'],
    ])
    expect(dataRows(commandComplete('SELECT 0'))).toEqual([])
    // A field longer than its row.
    expect(dataRows(message(BackendMessageType.DataRow, Buffer.from([0, 1]), int32(50), Buffer.from('4')))).toBeNull()
  })
})

describe('filterNotifications', () => {
  function notification(pid: number, channel: string, payload: string) {
    return message(BackendMessageType.NotificationResponse, int32(pid), cstr(channel), cstr(payload))
  }

  it('returns a response without notifications as is', () => {
    const response = Buffer.concat([
      commandComplete('NOTIFY'),
      readyForQuery(TransactionStatus.Idle),
    ])
    expect(filterNotifications(response, () => true, 7)).toBe(response)
  })

  it('drops rejected channels and names the connection as sender of the rest', () => {
    const response = Buffer.concat([
      commandComplete('NOTIFY'),
      notification(1, 'keep', 'a'),
      notification(1, 'drop', 'b'),
      readyForQuery(TransactionStatus.Idle),
    ])
    expect(filterNotifications(response, channel => channel === 'keep', 7)).toEqual(Buffer.concat([
      commandComplete('NOTIFY'),
      notification(7, 'keep', 'a'),
      readyForQuery(TransactionStatus.Idle),
    ]))
  })
})

describe('commandTags', () => {
  it('lists the CommandComplete tags in order', () => {
    expect(commandTags(Buffer.concat([
      commandComplete('BEGIN'),
      errorResponse('boom'),
      commandComplete('ROLLBACK'),
      readyForQuery(TransactionStatus.Idle),
    ]))).toEqual(['BEGIN', 'ROLLBACK'])
  })
})
