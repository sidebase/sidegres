import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import net from 'node:net'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { systemClock } from '../../../src/database/clock.ts'
import { createPGlite, Database } from '../../../src/database/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { ShadowDatabases, TransactionSharing } from '../../../src/prisma/index.ts'
import { FrontendMessageType, message, simpleQuery } from '../../../src/protocol/index.ts'
import { ClientConnection } from '../../../src/server/ClientConnection.ts'
import { ConnectionRegistry } from '../../../src/server/ConnectionRegistry.ts'
import { FrameBudget } from '../../../src/server/FrameBudget.ts'
import { WireClient } from '../../helpers/wire.ts'

function stallNextWrite(socket: net.Socket) {
  const write = socket._write.bind(socket)
  const stalled = Promise.withResolvers<() => void>()
  const spy = vi.spyOn(socket, '_write').mockImplementationOnce((data, encoding, callback) => {
    stalled.resolve(() => write(data, encoding, callback))
  })
  return {
    stalled: stalled.promise,
    restore: () => spy.mockRestore(),
  }
}

describe('server: connection backpressure', () => {
  const logger = silentLogger
  const registry = new ConnectionRegistry()
  const sockets = new Map<number, net.Socket>()
  const clients: WireClient[] = []
  let database: Database
  let listener: net.Server | undefined
  let port: number

  async function connect() {
    const client = await WireClient.connect(port)
    clients.push(client)
    const socket = sockets.get(client.processId)
    assert.ok(socket)
    return { client, socket }
  }

  beforeAll(async () => {
    database = new Database(await createPGlite(), {
      options: { borrowAfterMs: 0, backgroundTasks: false },
      logger,
    })
    const sharing = new TransactionSharing({ logger })
    const shadow = new ShadowDatabases({
      options: {
        shadowDatabase: false,
        extensions: [],
        synchronousCommit: false,
        borrowAfterMs: 0,
      },
      logger,
    })
    listener = net.createServer({ highWaterMark: 1024 }, (socket) => {
      const connection = new ClientConnection({
        socket,
        database,
        registry,
        sharing,
        shadow,
        serverParams: {},
        clock: systemClock,
        logger,
        frameBudget: new FrameBudget(),
      })
      sockets.set(connection.id, socket)
      socket.once('close', () => sockets.delete(connection.id))
    })
    listener.listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const address = listener.address()
    assert.ok(address && typeof address === 'object')
    port = address.port
  })

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      client.close()
    }
    await registry.closeAll()
  })

  afterAll(async () => {
    if (listener?.listening) {
      const closed = once(listener, 'close')
      listener.close()
      await closed
    }
    await database?.close()
  })

  it('waits for a slow reader without holding the idle database and preserves response order', async () => {
    const { client: probe } = await connect()
    await probe.query('CREATE TABLE flow_control (id int)')
    const { client: slow, socket } = await connect()
    const stalled = stallNextWrite(socket)

    const large = slow.query('SELECT repeat(\'x\', 2048)')
    const release = await stalled.stalled
    try {
      expect(socket.writableNeedDrain).toBe(true)
      const received = once(socket, 'data')
      await slow.writeFlushed(simpleQuery('INSERT INTO flow_control VALUES (1)'))
      await received
      expect((await probe.query('SELECT count(*) FROM flow_control')).rows).toEqual([
        ['0'],
      ])
    }
    finally {
      stalled.restore()
      release()
    }

    expect((await large).rows[0]?.[0]).toHaveLength(2048)
    expect((await slow.nextResult()).errors).toEqual([])
    expect((await probe.query('SELECT count(*) FROM flow_control')).rows).toEqual([
      ['1'],
    ])
  })

  it('cancels a drain wait when the connection closes', async () => {
    const { client, socket } = await connect()
    const stalled = stallNextWrite(socket)
    await client.writeFlushed(simpleQuery('SELECT repeat(\'x\', 2048)'))
    const release = await stalled.stalled
    try {
      expect(socket.writableNeedDrain).toBe(true)
      const received = once(socket, 'data')
      await client.writeFlushed(simpleQuery('SELECT 1'))
      await received
      const closed = once(socket, 'close')
      socket.destroy()
      await closed
      await vi.waitFor(() => expect(registry.list().some(connection => connection.id === client.processId)).toBe(false))
    }
    finally {
      stalled.restore()
      if (!socket.destroyed) {
        release()
      }
    }
  })

  it('pauses input when a pipeline queues behind a database waiter', async () => {
    const { client: owner } = await connect()
    const { client: waiter, socket } = await connect()
    await owner.query('BEGIN')
    try {
      const query = simpleQuery('SELECT 1')
      await waiter.writeFlushed(query)
      await vi.waitFor(() => expect(database.lock.status().waiting).toBe(1))
      expect(socket.isPaused()).toBe(false)

      await waiter.writeFlushed(Buffer.concat(Array.from<Buffer>({ length: 1024 }).fill(query)))
      await vi.waitFor(() => expect(socket.isPaused()).toBe(true))
      expect(database.lock.status().waiting).toBe(1)
    }
    finally {
      waiter.close()
      await owner.query('COMMIT')
    }
    await vi.waitFor(() => expect(registry.list().some(connection => connection.id === waiter.processId)).toBe(false))
  })

  it('ignores messages after Terminate in the same input chunk', async () => {
    const { client: probe } = await connect()
    await probe.query('CREATE TABLE terminated_pipeline (id int)')
    const { client } = await connect()
    const closed = once(client.socket, 'close')
    await client.writeFlushed(Buffer.concat([
      message(FrontendMessageType.Terminate),
      simpleQuery('INSERT INTO terminated_pipeline VALUES (1)'),
    ]))
    await closed
    expect((await probe.query('SELECT count(*) FROM terminated_pipeline')).rows).toEqual([
      ['0'],
    ])
  })
})
