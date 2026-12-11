import type { WireServer } from '../../../src/server/index.ts'
import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import net from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createPGlite, Database } from '../../../src/database/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { DEFAULT_SHADOW_DATABASE, ShadowDatabases, TransactionSharing } from '../../../src/prisma/index.ts'
import { createWireServer } from '../../../src/server/index.ts'
import { FakeClock } from '../../helpers/FakeClock.ts'
import { startupPacket, WireClient } from '../../helpers/wire.ts'

const MAX_INSTANCES = 2
/** Engines boot and close in the background: under load that takes seconds, past `vi.waitFor`'s 1 s default. */
const SETTLE_TIMEOUT_MS = 30_000
const QUEUE_TIMEOUT_MS = 5000

function settled(assertion: () => void) {
  return vi.waitFor(assertion, { timeout: SETTLE_TIMEOUT_MS, interval: 20 })
}

/** Sends a startup packet and collects everything until the server closes the socket. */
async function startupUntilClosed(port: number, database: string) {
  const socket = net.connect(port, '127.0.0.1')
  socket.on('error', () => {})
  await once(socket, 'connect')
  const chunks: Buffer[] = []
  socket.on('data', chunk => chunks.push(chunk))
  socket.write(startupPacket(database, 'spec'))
  await once(socket, 'close')
  return Buffer.concat(chunks)
}

describe('server: shadow database limit', () => {
  const clock = new FakeClock()
  const clients: WireClient[] = []
  let database: Database
  let shadow: ShadowDatabases
  let wire: WireServer

  beforeAll(async () => {
    database = new Database(await createPGlite(), {
      options: { borrowAfterMs: 0, backgroundTasks: false },
      logger: silentLogger,
    })
    shadow = new ShadowDatabases({
      options: {
        shadowDatabase: DEFAULT_SHADOW_DATABASE,
        extensions: [],
        synchronousCommit: false,
        borrowAfterMs: 0,
        maxInstances: MAX_INSTANCES,
        queueTimeoutMs: QUEUE_TIMEOUT_MS,
      },
      logger: silentLogger,
      ...clock,
    })
    wire = await createWireServer({
      database,
      sharing: new TransactionSharing({ logger: silentLogger }),
      shadow,
      options: {
        port: 0,
        hosts: ['127.0.0.1'],
        mainDatabaseAliases: new Set(),
        serverParams: {},
        maxConnections: 20,
      },
      logger: silentLogger,
      clock,
    })
  })

  afterAll(async () => {
    for (const client of clients) {
      client.close()
    }
    await wire?.close()
    await database?.close()
  })

  it('keeps at most maxInstances shadow databases, queues the rest and refuses them with 53300 after the timeout', { timeout: 60_000 }, async () => {
    const admitted = Array.from({ length: MAX_INSTANCES }, () => WireClient.connect(wire.port, DEFAULT_SHADOW_DATABASE))
    await settled(() => expect(shadow.activeCount).toBe(MAX_INSTANCES))
    const queued = WireClient.connect(wire.port, DEFAULT_SHADOW_DATABASE)
    await settled(() => expect(shadow.waitingCount).toBe(1))
    const refused = startupUntilClosed(wire.port, DEFAULT_SHADOW_DATABASE)
    await settled(() => expect(shadow.waitingCount).toBe(2))
    expect(shadow.activeCount).toBe(MAX_INSTANCES)

    const [first, second] = await Promise.all(admitted)
    clients.push(...[first, second].filter(client => client !== undefined))
    await first?.query('CREATE TABLE only_first (id int)')
    const main = await WireClient.connect(wire.port)
    clients.push(main)
    expect((await main.query('SELECT 1')).rows).toEqual([
      ['1'],
    ])

    first?.close()
    const next = await queued
    clients.push(next)
    expect((await next.query('SELECT * FROM only_first')).errors).toHaveLength(1)
    expect(shadow.activeCount).toBe(MAX_INSTANCES)

    clock.advance(QUEUE_TIMEOUT_MS)
    const response = await refused
    const fields = response.subarray(5).toString('utf8').split('\0')
    expect(fields).toContain('SFATAL')
    expect(fields).toContain('C53300')
    expect(fields.find(field => field.startsWith('M'))).toContain('too many shadow databases in use: 2 at a time, waited 5 s')
    expect(shadow.waitingCount).toBe(0)

    second?.close()
    next.close()
    await settled(() => expect(shadow.activeCount).toBe(0))
    expect((await main.query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
  })

  it('frees the place of a queued client that disconnects, so the next one gets the slot', { timeout: 60_000 }, async () => {
    const [holder, ...others] = await Promise.all(Array.from({ length: MAX_INSTANCES }, () => WireClient.connect(wire.port, DEFAULT_SHADOW_DATABASE)))
    clients.push(...others)
    await settled(() => expect(shadow.activeCount).toBe(MAX_INSTANCES))
    const leaver = net.connect(wire.port, '127.0.0.1')
    leaver.on('error', () => {})
    await once(leaver, 'connect')
    leaver.write(startupPacket(DEFAULT_SHADOW_DATABASE, 'spec'))
    await settled(() => expect(shadow.waitingCount).toBe(1))
    const next = WireClient.connect(wire.port, DEFAULT_SHADOW_DATABASE)
    await settled(() => expect(shadow.waitingCount).toBe(2))
    leaver.destroy()
    await settled(() => expect(shadow.waitingCount).toBe(1))
    holder?.close()
    const admitted = await next
    clients.push(admitted)
    expect((await admitted.query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
    expect(shadow.waitingCount).toBe(0)
    expect(shadow.activeCount).toBe(MAX_INSTANCES)
  })

  it('counts a queued shadow connection as shadow, so a data swap leaves it alone', { timeout: 60_000 }, async () => {
    for (const client of clients.splice(0))
      client.close()
    await settled(() => expect(shadow.activeCount).toBe(0))
    const holders = await Promise.all(Array.from({ length: MAX_INSTANCES }, () => WireClient.connect(wire.port, DEFAULT_SHADOW_DATABASE)))
    await settled(() => expect(shadow.activeCount).toBe(MAX_INSTANCES))
    const queued = WireClient.connect(wire.port, DEFAULT_SHADOW_DATABASE)
    await settled(() => expect(shadow.waitingCount).toBe(1))
    expect(wire.registry.list().filter(connection => connection.database === 'shadow')).toHaveLength(MAX_INSTANCES + 1)
    for (const holder of holders)
      holder.close()
    const admitted = await queued
    clients.push(admitted)
    expect((await admitted.query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
  })

  it('releases the slot of a shadow database that fails to boot', async () => {
    const failing = new ShadowDatabases({
      options: {
        shadowDatabase: DEFAULT_SHADOW_DATABASE,
        extensions: ['no_such_extension'],
        synchronousCommit: false,
        borrowAfterMs: 0,
        maxInstances: 1,
        queueTimeoutMs: QUEUE_TIMEOUT_MS,
      },
      logger: silentLogger,
      ...clock,
    })
    await expect(failing.create()).rejects.toMatchObject({ code: 'EXTENSION_UNKNOWN' })
    expect(failing.activeCount).toBe(0)
    await expect(failing.create()).rejects.toMatchObject({ code: 'EXTENSION_UNKNOWN' })
    expect(failing.activeCount).toBe(0)
    expect(failing.waitingCount).toBe(0)
  })
})
