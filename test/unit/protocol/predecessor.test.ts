import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import {
  CANCEL_REQUEST_CODE,
  cstr,
  FrameReader,
  int32,
  overwriteFinalStatus,
  parseFrontendMessage,
  readFinalStatus,
  readyForQuery,
  simpleQuery,
  SSL_REQUEST_CODE,
  sync,
  TransactionStatus,
} from '../../../src/protocol/index.ts'

/** The protocol tests of the predecessor server, assertions unchanged. */

const PROTOCOL_VERSION_3 = 196608

function startupPacket(params: Record<string, string>) {
  const body = Buffer.concat([
    int32(PROTOCOL_VERSION_3),
    ...Object.entries(params).flatMap(([key, value]) => [
      cstr(key),
      cstr(value),
    ]),
    Buffer.from([0]),
  ])
  return Buffer.concat([
    int32(body.length + 4),
    body,
  ])
}

function kinds(reader: FrameReader, chunk: Buffer) {
  return [
    ...reader.read(chunk),
  ].map(frame => frame.kind)
}

describe('predecessor: FrameReader', () => {
  it('reads requests before the startup packet, then messages', () => {
    const reader = new FrameReader()
    expect(kinds(reader, Buffer.concat([
      int32(8),
      int32(SSL_REQUEST_CODE),
    ]))).toEqual(['sslRequest'])
    expect(kinds(reader, Buffer.concat([
      int32(16),
      int32(CANCEL_REQUEST_CODE),
      int32(1),
      int32(0),
    ]))).toEqual(['cancelRequest'])

    const frames = [
      ...reader.read(Buffer.concat([
        startupPacket({ user: 'postgres', database: 'db' }),
        simpleQuery('SELECT 1'),
        sync(),
      ])),
    ]
    expect(frames.map(frame => frame.kind)).toEqual(['startup', 'message', 'message'])
    expect(frames[0]).toEqual({
      kind: 'startup',
      protocolVersion: 196608,
      params: { user: 'postgres', database: 'db' },
      protocolOptions: [],
    })
  })

  it('waits for the rest of a message split across chunks', () => {
    const reader = new FrameReader()
    reader.read(startupPacket({})).next()
    const query = simpleQuery('SELECT 42')
    expect(kinds(reader, query.subarray(0, 3))).toEqual([])
    expect(kinds(reader, query.subarray(3, 9))).toEqual([])
    expect([
      ...reader.read(query.subarray(9)),
    ]).toEqual([
      { kind: 'message', raw: query },
    ])
  })

  it('stops at data that is not the Postgres protocol', () => {
    expect(kinds(new FrameReader(), Buffer.from('GET / HTTP/1.1\r\n\r\n'))).toEqual(['invalid'])

    const reader = new FrameReader()
    reader.read(startupPacket({})).next()
    expect(kinds(reader, Buffer.concat([
      sync(),
      Buffer.from('Q'),
      int32(2),
      sync(),
    ]))).toEqual(['message', 'invalid'])
  })
})

describe('predecessor: protocol', () => {
  it('parses the SQL of a query', () => {
    expect(parseFrontendMessage(simpleQuery('SELECT 1'))).toMatchObject({ type: 'Q', sql: 'SELECT 1' })
  })

  it('reads and overwrites the status of the last ReadyForQuery', () => {
    expect(readFinalStatus(sync())).toBeNull()
    const response = Buffer.concat([
      readyForQuery(TransactionStatus.InTransaction),
      readyForQuery(TransactionStatus.FailedTransaction),
    ])
    expect(readFinalStatus(response)).toBe(TransactionStatus.FailedTransaction)
    overwriteFinalStatus(response, TransactionStatus.Idle)
    expect(readFinalStatus(response)).toBe(TransactionStatus.Idle)
  })
})
