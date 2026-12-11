import type { SidegresServer } from '../../../src/index.ts'
import { Buffer } from 'node:buffer'
import net from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cstr, int32 } from '../../../src/protocol/index.ts'
import { startTestServer } from '../../helpers/server.ts'
import { WireClient } from '../../helpers/wire.ts'

interface BackendMessage {
  type: string
  body: Buffer
}

function startup(major: number, minor: number, params: Record<string, string>) {
  const body = Buffer.concat([
    int32((major << 16) | minor),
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

function splitMessages(bytes: Buffer) {
  const messages: BackendMessage[] = []
  let offset = 0
  while (offset + 5 <= bytes.length) {
    const length = bytes.readInt32BE(offset + 1)
    messages.push({
      type: String.fromCharCode(bytes[offset] ?? 0),
      body: bytes.subarray(offset + 5, offset + 1 + length),
    })
    offset += 1 + length
  }
  return messages
}

/** Sends a startup packet; resolves with the messages up to the first ReadyForQuery, or all of them once the server closes. */
async function handshake(port: number, packet: Buffer) {
  const socket = net.connect({ port, host: '127.0.0.1' })
  const chunks: Buffer[] = []
  try {
    return await new Promise<{ messages: BackendMessage[], closed: boolean }>((resolve, reject) => {
      socket.on('error', reject)
      socket.on('data', (chunk: Buffer) => {
        chunks.push(chunk)
        const messages = splitMessages(Buffer.concat(chunks))
        if (messages.some(entry => entry.type === 'Z')) {
          resolve({ messages, closed: false })
        }
      })
      socket.on('close', () => resolve({
        messages: splitMessages(Buffer.concat(chunks)),
        closed: true,
      }))
      socket.write(packet)
    })
  }
  finally {
    socket.destroy()
  }
}

function errorFields(body: Buffer) {
  return Object.fromEntries(body.toString('utf8').split('\0').filter(field => field !== '').map(field => [
    field[0],
    field.slice(1),
  ]))
}

describe('server: startup protocol version', () => {
  let server: SidegresServer
  beforeAll(async () => {
    server = await startTestServer()
  })
  afterAll(async () => {
    await server.close()
  })

  it.each([
    [2, 0],
    [99, 1],
    [1234, 5681],
  ])('refuses protocol %i.%i with FATAL 0A000 and closes', { timeout: 10_000 }, async (major, minor) => {
    const { messages, closed } = await handshake(server.port, startup(major, minor, { user: 'postgres' }))
    expect(closed).toBe(true)
    expect(messages.map(entry => entry.type)).toEqual(['E'])
    expect(errorFields(messages[0]?.body ?? Buffer.alloc(0))).toMatchObject({
      S: 'FATAL',
      C: '0A000',
      M: `unsupported frontend protocol ${major}.${minor}: server supports 3.0 to 3.0`,
    })
    const other = await WireClient.connect(server.port)
    try {
      expect((await other.query('SELECT 1')).rows).toEqual([
        ['1'],
      ])
    }
    finally {
      other.close()
    }
  })

  it('fully closes a refused startup, so peers that keep their side open do not use up the pending slots', { timeout: 20_000 }, async () => {
    // maxConnections 1: two pending sockets at most.
    const small = await startTestServer({ maxConnections: 1 })
    const peers: net.Socket[] = []
    try {
      for (const packet of [
        startup(2, 0, { user: 'postgres' }),
        startup(3, 0, { user: 'postgres', database: 'missing' }),
        startup(2, 0, { user: 'postgres' }),
      ]) {
        const peer = net.connect({ port: small.port, host: '127.0.0.1', allowHalfOpen: true })
        peer.on('error', () => {})
        peers.push(peer)
        const answered = new Promise(resolve => peer.once('data', resolve))
        peer.write(packet)
        await answered
      }
      const other = await WireClient.connect(small.port)
      try {
        expect((await other.query('SELECT 1')).rows).toEqual([
          ['1'],
        ])
      }
      finally {
        other.close()
      }
    }
    finally {
      for (const peer of peers)
        peer.destroy()
      await small.close()
    }
  })

  it('answers a newer 3.x minor and _pq_ options with NegotiateProtocolVersion, then serves 3.0', { timeout: 10_000 }, async () => {
    const { messages } = await handshake(server.port, startup(3, 2, { 'user': 'postgres', '_pq_.test_option': 'on' }))
    expect(messages[0]?.type).toBe('v')
    const negotiate = messages[0]?.body ?? Buffer.alloc(0)
    expect(negotiate.readInt32BE(0)).toBe(3 << 16)
    expect(negotiate.readInt32BE(4)).toBe(1)
    expect(negotiate.subarray(8).toString('utf8')).toBe('_pq_.test_option\0')
    expect(messages[1]?.type).toBe('R')
    expect(messages.at(-1)?.type).toBe('Z')
  })

  it('sends no NegotiateProtocolVersion for plain 3.0', { timeout: 10_000 }, async () => {
    const { messages } = await handshake(server.port, startup(3, 0, { user: 'postgres' }))
    expect(messages.map(entry => entry.type)).not.toContain('v')
    expect(messages[0]?.type).toBe('R')
  })
})
