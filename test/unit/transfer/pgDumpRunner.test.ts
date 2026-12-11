import type { PGlite } from '@electric-sql/pglite'
import { Buffer } from 'node:buffer'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPGlite } from '../../../src/database/index.ts'
import { framePGliteForDump, MessageFramer } from '../../../src/transfer/sql/pgDumpRunner.ts'

function int32(value: number) {
  const bytes = Buffer.alloc(4)
  bytes.writeInt32BE(value)
  return bytes
}

function untyped(code: number, body: Buffer = Buffer.alloc(0)) {
  return Buffer.concat([
    int32(8 + body.length),
    int32(code),
    body,
  ])
}

const STARTUP = untyped(196608, Buffer.from('user\0postgres\0database\0template1\0\0'))
const SSL_REQUEST = untyped(80877103)
const GSSENC_REQUEST = untyped(80877104)

function query(sql: string) {
  const body = Buffer.from(`${sql}\0`)
  return Buffer.concat([
    Buffer.from('Q'),
    int32(4 + body.length),
    body,
  ])
}

function split(bytes: Uint8Array, size: number) {
  const parts: Uint8Array[] = []
  for (let offset = 0; offset < bytes.length; offset += size) {
    parts.push(bytes.subarray(offset, offset + size))
  }
  return parts
}

function started() {
  const framer = new MessageFramer()
  framer.push(STARTUP)
  return framer
}

describe('message framer', () => {
  it('holds a message split at 8192 bytes until the rest arrives', () => {
    const framer = started()
    const message = query(`SELECT '${'x'.repeat(9000)}'`)
    const [head, tail] = split(message, 8192)
    expect(framer.push(head!)).toBeNull()
    expect(framer.pendingBytes).toBe(8192)
    expect(Buffer.from(framer.push(tail!)!)).toEqual(message)
    expect(framer.pendingBytes).toBe(0)
  })

  it('returns several complete messages at once and keeps the partial tail', () => {
    const framer = started()
    const first = query('SELECT 1')
    const second = query('SELECT 2')
    const third = query('SELECT 3')
    const stream = Buffer.concat([first, second, third])
    const cut = first.length + second.length + 3
    expect(Buffer.from(framer.push(stream.subarray(0, cut))!)).toEqual(Buffer.concat([first, second]))
    expect(framer.pendingBytes).toBe(3)
    expect(Buffer.from(framer.push(stream.subarray(cut))!)).toEqual(third)
  })

  it('keeps every byte in order across one-byte writes', () => {
    const framer = new MessageFramer()
    const stream = Buffer.concat([
      SSL_REQUEST,
      GSSENC_REQUEST,
      STARTUP,
      query('SELECT 1'),
      query(`SELECT '${'y'.repeat(300)}'`),
    ])
    const out = split(stream, 1).map(part => framer.push(part)).filter(part => part !== null)
    expect(Buffer.concat(out)).toEqual(stream)
    expect(framer.pendingBytes).toBe(0)
  })

  it('frames the untyped startup, SSLRequest and GSSENCRequest messages', () => {
    const framer = new MessageFramer()
    expect(Buffer.from(framer.push(SSL_REQUEST)!)).toEqual(SSL_REQUEST)
    expect(Buffer.from(framer.push(GSSENC_REQUEST)!)).toEqual(GSSENC_REQUEST)
    expect(framer.push(STARTUP.subarray(0, 6))).toBeNull()
    expect(Buffer.from(framer.push(STARTUP.subarray(6))!)).toEqual(STARTUP)
    const select = query('SELECT 1')
    expect(Buffer.from(framer.push(select)!)).toEqual(select)
  })

  it('rejects an unknown startup code', () => {
    expect(() => new MessageFramer().push(untyped(1234))).toThrow(/unknown startup message/)
  })

  it('copies a held partial message', () => {
    const framer = started()
    const message = query('SELECT 42')
    const head = Uint8Array.from(message.subarray(0, 6))
    framer.push(head)
    head.fill(0)
    expect(Buffer.from(framer.push(message.subarray(6))!)).toEqual(message)
  })
})

describe('framed PGlite', () => {
  let pglite: PGlite

  beforeAll(async () => {
    pglite = (await createPGlite()).pglite
  })

  afterAll(async () => {
    await pglite.close()
  })

  it('answers a query over 8192 bytes with one merged chunk', async () => {
    const { pg } = framePGliteForDump(pglite)
    await pg.execProtocolRawStream(STARTUP, {
      onRawData: () => {},
    })
    const payload = 'z'.repeat(200_000)
    const received: Uint8Array[] = []
    for (const part of split(query(`SELECT '${payload}' AS v`), 8192)) {
      await pg.execProtocolRawStream(part, {
        onRawData: chunk => received.push(chunk),
      })
    }
    expect(received).toHaveLength(1)
    const response = Buffer.from(received[0]!)
    expect(response.includes(payload)).toBe(true)
    expect(String.fromCharCode(response[response.length - 6]!)).toBe('Z')
  })

  it('delegates every other member to the instance', async () => {
    const { pg } = framePGliteForDump(pglite)
    const { rows } = await pg.query<{ one: number }>('SELECT 1 AS one')
    expect(rows).toEqual([
      { one: 1 },
    ])
    expect(pg.Module).toBe(pglite.Module)
    expect(pg.isInTransaction()).toBe(false)
  })
})
