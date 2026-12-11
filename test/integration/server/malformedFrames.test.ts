import type { WireClient } from '../../helpers/wire.ts'
import { Buffer } from 'node:buffer'
import net from 'node:net'
import { describe, expect, it } from 'vitest'
import { int32, MAX_LARGE_MESSAGE_LENGTH, MAX_SMALL_MESSAGE_LENGTH, simpleQuery } from '../../../src/protocol/index.ts'
import { startTestServer } from '../../helpers/server.ts'
import { WireClient as Client, startupPacket } from '../../helpers/wire.ts'
import { useTestServer } from './context.ts'

/** A frame header: type byte and the int32 length as sent (it counts itself, not the type byte). */
function header(type: string, length: number) {
  return Buffer.concat([
    Buffer.from(type, 'latin1'),
    int32(length),
  ])
}

describe('server: malformed frames after startup', () => {
  const { connect } = useTestServer()

  /** Sends `bytes`; the server must answer FATAL 08P01, close, and not grow while doing so. */
  async function refused(client: WireClient, bytes: Buffer) {
    const closed = new Promise<void>(resolve => client.socket.once('close', () => resolve()))
    const before = process.memoryUsage().rss
    client.socket.write(bytes)
    await closed
    expect(client.fatalCodes).toEqual(['08P01'])
    expect(process.memoryUsage().rss - before).toBeLessThan(64 * 1024 ** 2)
  }

  async function stillServes() {
    const other = await connect()
    expect((await other.query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
  }

  it('an unknown message type: FATAL 08P01 and close, memory bounded, other clients unaffected', { timeout: 10_000 }, async () => {
    const client = await connect()
    await refused(client, header('z', 4))
    expect(client.errors.at(-1)).toContain('invalid frontend message type')
    await stillServes()
  })

  it.each([
    ['length 0', 0],
    ['length 3', 3],
    ['a negative length', -1],
    ['length 2^31-1', 2 ** 31 - 1],
    ['one byte over the large message limit', MAX_LARGE_MESSAGE_LENGTH + 1],
  ])('a Query with %s is refused at once, not buffered', { timeout: 10_000 }, async (_name, length) => {
    const client = await connect()
    await refused(client, header('Q', length))
    await stillServes()
  })

  it('a small message type over its limit is refused at once', { timeout: 10_000 }, async () => {
    const client = await connect()
    await refused(client, header('S', MAX_SMALL_MESSAGE_LENGTH + 1))
    await stillServes()
  })

  it('a client that announces a huge frame and stalls blocks no one; its buffer holds only what it sent', { timeout: 10_000 }, async () => {
    const stalled = await connect()
    const before = process.memoryUsage().rss
    await stalled.writeFlushed(Buffer.concat([
      header('Q', 512 * 1024 ** 2),
      Buffer.alloc(1024 ** 2, 0x41),
    ]))
    await stillServes()
    expect(process.memoryUsage().rss - before).toBeLessThan(64 * 1024 ** 2)
    const closed = new Promise<void>(resolve => stalled.socket.once('close', () => resolve()))
    stalled.close()
    await closed
    await stillServes()
  })

  it('a frame longer than the bytes sent waits for the rest, then runs', { timeout: 10_000 }, async () => {
    const client = await connect()
    const sql = Buffer.from('SELECT 7\0')
    const frame = Buffer.concat([
      header('Q', sql.length + 4),
      sql,
    ])
    await client.writeFlushed(frame.subarray(0, 7))
    const result = client.send(frame.subarray(7))
    expect((await result).rows).toEqual([
      ['7'],
    ])
  })
})

describe('server: a protocol violation inside a transaction', () => {
  it('a half-open peer cannot keep the lock: the connection is cleaned up and others are served', { timeout: 15_000 }, async () => {
    const server = await startTestServer({
      prisma: { borrowAfterMs: 0 },
    })
    const socket = net.connect({ port: server.port, host: '127.0.0.1', allowHalfOpen: true })
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve)
        socket.once('error', reject)
      })
      socket.on('error', () => {})
      let received = ''
      // ReadyForQuery: type, length 5.
      const READY = `Z${String.fromCharCode(0, 0, 0, 5)}`
      const ready = async (count: number) => {
        while (received.split(READY).length - 1 < count)
          await new Promise(resolve => socket.once('data', resolve))
      }
      socket.on('data', (chunk: Buffer) => {
        received += chunk.toString('latin1')
      })
      socket.write(startupPacket('postgres', 'half-open'))
      await ready(1)
      socket.write(simpleQuery('BEGIN; CREATE TEMP TABLE held (id int); INSERT INTO held VALUES (1)'))
      await ready(2)
      // The peer keeps its side open after the server's FATAL.
      socket.write(header('z', 4))
      const other = await Client.connect(server.port)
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
      socket.destroy()
      await server.close()
    }
  })
})
