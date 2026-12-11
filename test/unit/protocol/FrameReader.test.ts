import type { Frame } from '../../../src/protocol/index.ts'
import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import {
  CANCEL_REQUEST_CODE,
  FrameReader,
  GSSENC_REQUEST_CODE,
  int32,
  MAX_LARGE_MESSAGE_LENGTH,
  MAX_SMALL_MESSAGE_LENGTH,
  MAX_STARTUP_PACKET_LENGTH,
  simpleQuery,
  SSL_REQUEST_CODE,
  sync,
} from '../../../src/protocol/index.ts'
import { requestPacket, startupPacket } from './helpers.ts'

function kinds(reader: FrameReader, chunk: Buffer) {
  return [
    ...reader.read(chunk),
  ].map(frame => frame.kind)
}

function startedReader() {
  const reader = new FrameReader()
  expect(kinds(reader, startupPacket({}))).toEqual(['startup'])
  return reader
}

describe('frameReader before startup', () => {
  it('reads the startup packet with its parameters', () => {
    const frames = [
      ...new FrameReader().read(startupPacket({ user: 'postgres', database: 'db', application_name: 'test' })),
    ]
    expect(frames).toEqual([
      {
        kind: 'startup',
        protocolVersion: 196608,
        params: { user: 'postgres', database: 'db', application_name: 'test' },
        protocolOptions: [],
      },
    ])
  })

  it('reads an SSLRequest and a GSSENCRequest as sslRequest and stays before startup', () => {
    const reader = new FrameReader()
    expect(kinds(reader, requestPacket(SSL_REQUEST_CODE))).toEqual(['sslRequest'])
    expect(kinds(reader, requestPacket(GSSENC_REQUEST_CODE))).toEqual(['sslRequest'])
    expect(kinds(reader, startupPacket({ user: 'u' }))).toEqual(['startup'])
  })

  it('reads a CancelRequest', () => {
    expect([
      ...new FrameReader().read(requestPacket(CANCEL_REQUEST_CODE, 7, 42)),
    ]).toEqual([
      {
        kind: 'cancelRequest',
        processId: 7,
        secretKey: int32(42),
      },
    ])
    expect(kinds(new FrameReader(), requestPacket(CANCEL_REQUEST_CODE, 7))).toEqual(['invalid'])
  })

  it('reads requests before the startup packet, then messages, all in one chunk', () => {
    const reader = new FrameReader()
    const chunk = Buffer.concat([
      requestPacket(SSL_REQUEST_CODE),
      startupPacket({ user: 'postgres' }),
      simpleQuery('SELECT 1'),
      sync(),
    ])
    expect(kinds(reader, chunk)).toEqual([
      'sslRequest',
      'startup',
      'message',
      'message',
    ])
  })

  it('waits for a startup packet split across chunks', () => {
    const reader = new FrameReader()
    const packet = startupPacket({ user: 'postgres', database: 'db' })
    expect(kinds(reader, packet.subarray(0, 4))).toEqual([])
    expect(kinds(reader, packet.subarray(4, 12))).toEqual([])
    expect(kinds(reader, packet.subarray(12))).toEqual(['startup'])
  })

  it('rejects a startup length below the header size or above the startup maximum', () => {
    expect(kinds(new FrameReader(), Buffer.concat([
      int32(7),
      int32(0),
    ]))).toEqual(['invalid'])
    expect(kinds(new FrameReader(), Buffer.concat([
      int32(MAX_STARTUP_PACKET_LENGTH + 1),
      int32(0x0003_0000),
    ]))).toEqual(['invalid'])
    expect(kinds(new FrameReader(), Buffer.concat([
      int32(MAX_LARGE_MESSAGE_LENGTH),
      int32(0x0003_0000),
    ]))).toEqual(['invalid'])
  })

  it('waits for an incomplete startup packet at the exact startup size limit', () => {
    expect(kinds(new FrameReader(), Buffer.concat([
      int32(MAX_STARTUP_PACKET_LENGTH),
      int32(0x0003_0000),
    ]))).toEqual([])
  })

  it('rejects data that is not the Postgres protocol', () => {
    expect(kinds(new FrameReader(), Buffer.from('GET / HTTP/1.1\r\n\r\n'))).toEqual(['invalid'])
  })
})

describe('frameReader after startup', () => {
  it('reads several messages from one chunk', () => {
    const reader = startedReader()
    const first = simpleQuery('SELECT 1')
    const second = simpleQuery('SELECT 2')
    const frames = [
      ...reader.read(Buffer.concat([
        first,
        second,
        sync(),
      ])),
    ]
    expect(frames).toEqual([
      { kind: 'message', raw: first },
      { kind: 'message', raw: second },
      {
        kind: 'message',
        raw: sync(),
      },
    ])
  })

  it('waits for the rest of a message split across chunks', () => {
    const reader = startedReader()
    const query = simpleQuery('SELECT 42')
    expect(kinds(reader, query.subarray(0, 3))).toEqual([])
    expect(kinds(reader, query.subarray(3, 9))).toEqual([])
    expect(kinds(reader, query.subarray(9, -1))).toEqual([])
    expect([
      ...reader.read(query.subarray(-1)),
    ]).toEqual([
      { kind: 'message', raw: query },
    ])
  })

  it('keeps a trailing partial message for the next chunk', () => {
    const reader = startedReader()
    const query = simpleQuery('SELECT 42')
    const chunk = Buffer.concat([
      sync(),
      query.subarray(0, 6),
    ])
    expect(kinds(reader, chunk)).toEqual(['message'])
    expect([
      ...reader.read(query.subarray(6)),
    ]).toEqual([
      { kind: 'message', raw: query },
    ])
  })

  it('assembles many fragments without treating spare capacity as another message', () => {
    const reader = startedReader()
    const query = simpleQuery(`SELECT '${'x'.repeat(32 * 1024)}'`)
    const next = simpleQuery('SELECT 2')
    const stream = Buffer.concat([query, next])
    const messages: Frame[] = []
    for (let offset = 0; offset < stream.length; offset += 31) {
      messages.push(...reader.read(stream.subarray(offset, offset + 31)))
    }
    expect(messages).toEqual([
      { kind: 'message', raw: query },
      { kind: 'message', raw: next },
    ])
    expect(kinds(reader, Buffer.alloc(0))).toEqual([])
  })

  it('returns a copy that does not change when the input buffer is reused', () => {
    const reader = startedReader()
    const chunk = simpleQuery('SELECT 1')
    const frames: Frame[] = [
      ...reader.read(chunk),
    ]
    chunk.fill(0)
    expect(frames).toEqual([
      {
        kind: 'message',
        raw: simpleQuery('SELECT 1'),
      },
    ])
  })

  it('rejects a message length below 4 and stops reading', () => {
    const reader = startedReader()
    const chunk = Buffer.concat([
      sync(),
      Buffer.from('Q'),
      int32(3),
      sync(),
    ])
    expect(kinds(reader, chunk)).toEqual(['message', 'invalid'])
  })

  it('rejects a message length above the large message limit', () => {
    const reader = startedReader()
    expect(kinds(reader, Buffer.concat([
      Buffer.from('Q'),
      int32(MAX_LARGE_MESSAGE_LENGTH + 1),
    ]))).toEqual(['invalid'])
  })

  it('accepts a header announcing exactly the maximum length and waits for the body', () => {
    const reader = startedReader()
    expect(kinds(reader, Buffer.concat([
      Buffer.from('Q'),
      int32(MAX_LARGE_MESSAGE_LENGTH),
    ]))).toEqual([])
  })

  it('rejects an unknown message type with a reason, before reading its length', () => {
    const frames = [
      ...startedReader().read(Buffer.concat([
        Buffer.from('z'),
        int32(4),
      ])),
    ]
    expect(frames).toEqual([
      { kind: 'invalid', reason: 'invalid frontend message type 122' },
    ])
    // A password message after startup: there is no authentication to answer.
    expect([
      ...startedReader().read(Buffer.concat([
        Buffer.from('p'),
        int32(11),
        Buffer.from('secret\0'),
      ])),
    ]).toEqual([
      { kind: 'invalid', reason: 'invalid frontend message type 112' },
    ])
  })

  it('limits types without SQL or data to the small message length', () => {
    expect(kinds(startedReader(), Buffer.concat([
      Buffer.from('S'),
      int32(MAX_SMALL_MESSAGE_LENGTH + 1),
    ]))).toEqual(['invalid'])
    expect(kinds(startedReader(), Buffer.concat([
      Buffer.from('S'),
      int32(MAX_SMALL_MESSAGE_LENGTH),
    ]))).toEqual([])
    expect(kinds(startedReader(), Buffer.concat([
      Buffer.from('d'),
      int32(MAX_SMALL_MESSAGE_LENGTH + 1),
    ]))).toEqual([])
  })

  it('rejects a negative length', () => {
    expect(kinds(startedReader(), Buffer.concat([
      Buffer.from('Q'),
      int32(-1),
    ]))).toEqual(['invalid'])
  })

  it('reports the bytes of an unfinished message, and keeps only them of a big chunk', () => {
    const reader = startedReader()
    const done = Buffer.concat([
      Buffer.from('Q'),
      int32(2 * 1024 ** 2 + 4),
      Buffer.alloc(2 * 1024 ** 2),
    ])
    const partial = Buffer.concat([
      Buffer.from('Q'),
      int32(100),
      Buffer.from('SELECT'),
    ])
    expect(kinds(reader, Buffer.concat([done, partial]))).toEqual(['message'])
    expect(reader.pendingBytes).toBe(partial.length)
    expect(kinds(reader, Buffer.alloc(100 + 1 - partial.length))).toEqual(['message'])
    expect(reader.pendingBytes).toBe(0)
  })
})
