import type { WireServer } from '../../../src/server/index.ts'
import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import net from 'node:net'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createPGlite, Database } from '../../../src/database/index.ts'
import { ShadowDatabases, TransactionSharing } from '../../../src/prisma/index.ts'
import { BackendMessageType } from '../../../src/protocol/index.ts'
import { STARTUP_TIMEOUT_MS, TERMINATE_GRACE_MS } from '../../../src/server/ClientConnection.ts'
import { createWireServer } from '../../../src/server/index.ts'
import { FakeClock } from '../../helpers/FakeClock.ts'
import { startupPacket, WireClient } from '../../helpers/wire.ts'

const MAX_CONNECTIONS = 2

function connectRaw(port: number) {
  const socket = net.connect(port, '127.0.0.1')
  socket.on('error', () => {})
  return once(socket, 'connect').then(() => socket)
}

/** Everything the server sends until it closes the socket. */
async function readUntilClosed(socket: net.Socket) {
  const chunks: Buffer[] = []
  socket.on('data', chunk => chunks.push(chunk))
  await once(socket, 'close')
  return Buffer.concat(chunks)
}

describe('server: connection limits', () => {
  const clock = new FakeClock()
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }
  const clients: WireClient[] = []
  const sockets: net.Socket[] = []
  let database: Database
  let wire: WireServer
  let listeners: net.Server[] = []

  async function connect() {
    const client = await WireClient.connect(wire.port)
    clients.push(client)
    return client
  }

  async function raw() {
    const socket = await connectRaw(wire.port)
    sockets.push(socket)
    return socket
  }

  /** Sockets the listener still holds open, refused ones included. */
  function serverSockets() {
    const [listener] = listeners
    return new Promise<number>((resolve, reject) => {
      if (listener === undefined) {
        reject(new Error('no listener'))
        return
      }
      listener.getConnections((error, count) => error
        ? reject(error)
        : resolve(count))
    })
  }

  async function waitForConnections(count: number) {
    await vi.waitFor(() => expect(wire.registry.size).toBe(count))
  }

  beforeAll(async () => {
    database = new Database(await createPGlite(), {
      options: { borrowAfterMs: 0, backgroundTasks: false },
      logger,
    })
    const createServer = vi.spyOn(net, 'createServer')
    wire = await createWireServer({
      database,
      sharing: new TransactionSharing({ logger }),
      shadow: new ShadowDatabases({
        options: {
          shadowDatabase: false,
          extensions: [],
          synchronousCommit: false,
          borrowAfterMs: 0,
        },
        logger,
      }),
      options: {
        port: 0,
        hosts: ['127.0.0.1'],
        mainDatabaseAliases: new Set(),
        serverParams: {},
        maxConnections: MAX_CONNECTIONS,
      },
      logger,
      clock,
    })
    listeners = createServer.mock.results.flatMap(result => result.type === 'return'
      ? [result.value]
      : [])
    createServer.mockRestore()
  })

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      client.close()
    }
    for (const socket of sockets.splice(0)) {
      socket.destroy()
    }
    await waitForConnections(0)
    vi.clearAllMocks()
  })

  afterAll(async () => {
    await wire?.close()
    await database?.close()
  })

  it('closes a connection that sends no startup packet within the startup timeout', async () => {
    const socket = await raw()
    await waitForConnections(1)
    const closed = readUntilClosed(socket)
    clock.advance(STARTUP_TIMEOUT_MS - 1)
    expect(socket.destroyed).toBe(false)
    clock.advance(1)
    expect((await closed).length).toBe(0)
    await waitForConnections(0)
  })

  it('keeps a connection open past the startup timeout once startup finished', async () => {
    const client = await connect()
    clock.advance(STARTUP_TIMEOUT_MS * 2)
    expect((await client.query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
  })

  it('refuses a client past maxConnections with FATAL 53300 and accepts again once one leaves', async () => {
    const first = await connect()
    await connect()
    const refused = await raw()
    refused.write(startupPacket('postgres', 'spec'))
    const response = await readUntilClosed(refused)
    expect(String.fromCharCode(response[0] ?? 0)).toBe(BackendMessageType.ErrorResponse)
    const fields = response.subarray(5).toString('utf8').split('\0')
    expect(fields).toContain('SFATAL')
    expect(fields).toContain('C53300')
    expect(wire.registry.size).toBe(MAX_CONNECTIONS)

    first.close()
    await waitForConnections(MAX_CONNECTIONS - 1)
    expect((await (await connect()).query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
  })

  it('does not count silent sockets toward maxConnections, but caps them', async () => {
    const silent = await Promise.all(Array.from({ length: MAX_CONNECTIONS * 2 - 1 }, () => raw()))
    await waitForConnections(silent.length)
    expect((await (await connect()).query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
    await raw()
    await waitForConnections(MAX_CONNECTIONS * 2 + 1)
    const response = await readUntilClosed(await raw())
    expect(response.subarray(5).toString('utf8').split('\0')).toContain('C53300')
    clock.advance(STARTUP_TIMEOUT_MS)
    await waitForConnections(1)
  })

  it('destroys a refused socket whose peer keeps its side open', async () => {
    await Promise.all(Array.from({ length: MAX_CONNECTIONS * 2 }, () => raw()))
    await waitForConnections(MAX_CONNECTIONS * 2)
    const socket = net.connect({ port: wire.port, host: '127.0.0.1', allowHalfOpen: true })
    socket.on('error', () => {})
    sockets.push(socket)
    const ended = once(socket, 'end')
    socket.resume()
    await ended
    expect(await serverSockets()).toBe(MAX_CONNECTIONS * 2 + 1)
    clock.advance(TERMINATE_GRACE_MS)
    await vi.waitFor(async () => expect(await serverSockets()).toBe(MAX_CONNECTIONS * 2))
  })

  it('logs an accept error and keeps serving', async () => {
    expect(listeners).toHaveLength(1)
    const [listener] = listeners
    listener?.emit('error', Object.assign(new Error('accept EMFILE'), { code: 'EMFILE' }))
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('could not accept new connection'), 'accept EMFILE')
    expect((await (await connect()).query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
  })
})
