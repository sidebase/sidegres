import type { WireServer } from '../../../src/server/index.ts'
import { Buffer } from 'node:buffer'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createPGlite, Database } from '../../../src/database/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { ShadowDatabases, TransactionSharing } from '../../../src/prisma/index.ts'
import { cstr, int32 } from '../../../src/protocol/index.ts'
import { OVER_BUDGET_TIMEOUT_MS, PARTIAL_FRAME_TIMEOUT_MS } from '../../../src/server/ClientConnection.ts'
import { createWireServer, FrameBudget } from '../../../src/server/index.ts'
import { FakeClock } from '../../helpers/FakeClock.ts'
import { WireClient } from '../../helpers/wire.ts'

const MiB = 1024 ** 2
const BUDGET = 4 * MiB

/** A Query of about `size` bytes whose result is the length of its literal. */
function bigQuery(size: number) {
  const sql = cstr(`SELECT length('${'a'.repeat(size)}')`)
  return {
    frame: Buffer.concat([
      Buffer.from('Q'),
      int32(sql.length + 4),
      sql,
    ]),
    length: String(size),
  }
}

describe('server: frame budget', () => {
  const clock = new FakeClock()
  const budget = new FrameBudget(BUDGET)
  const clients: WireClient[] = []
  let database: Database
  let wire: WireServer

  async function connect() {
    const client = await WireClient.connect(wire.port)
    clients.push(client)
    return client
  }

  beforeAll(async () => {
    database = new Database(await createPGlite(), {
      options: { borrowAfterMs: 0, backgroundTasks: false },
      logger: silentLogger,
    })
    wire = await createWireServer({
      database,
      sharing: new TransactionSharing({ logger: silentLogger }),
      shadow: new ShadowDatabases({
        options: {
          shadowDatabase: false,
          extensions: [],
          synchronousCommit: false,
          borrowAfterMs: 0,
        },
        logger: silentLogger,
      }),
      options: {
        port: 0,
        hosts: ['127.0.0.1'],
        mainDatabaseAliases: new Set(),
        serverParams: {},
        maxConnections: 20,
      },
      logger: silentLogger,
      clock,
      frameBudget: budget,
    })
  })

  afterEach(async () => {
    clients.splice(0).forEach(client => client.close())
    await vi.waitFor(() => expect(wire.registry.size).toBe(0))
    expect(budget.usedBytes).toBe(0)
  })

  afterAll(async () => {
    await wire.close()
    await database.close()
  })

  it('holds back big unfinished messages past the budget, lets them finish in turn and keeps serving small clients', { timeout: 30_000 }, async () => {
    const big = await Promise.all([0, 1, 2].map(() => connect()))
    const queries = big.map(() => bigQuery(6 * MiB))
    // The first 3 MiB of each: 9 MiB unbounded.
    for (const [index, client] of big.entries())
      client.socket.write(queries[index]!.frame.subarray(0, 3 * MiB))
    await vi.waitFor(() => expect(budget.usedBytes).toBeGreaterThan(BUDGET), { timeout: 10_000 })
    const small = await connect()
    expect((await small.query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
    expect(budget.usedBytes).toBeLessThan(BUDGET + 2 * MiB)
    const results = big.map(client => client.nextResult())
    for (const [index, client] of big.entries())
      client.socket.write(queries[index]!.frame.subarray(3 * MiB))
    for (const [index, result] of results.entries()) {
      expect((await result).rows).toEqual([
        [queries[index]!.length],
      ])
    }
    expect((await small.query('SELECT 2')).rows).toEqual([
      ['2'],
    ])
  })

  it('keeps a slow client that sends a byte every 20 s', { timeout: 30_000 }, async () => {
    const slow = await connect()
    const query = bigQuery(10)
    const result = slow.nextResult()
    // 3 bytes, 20 s apart: 60 s for one message, but never 30 s without data.
    for (let offset = 0; offset < 3; offset++) {
      slow.socket.write(query.frame.subarray(offset, offset + 1))
      await vi.waitFor(() => expect(budget.usedBytes).toBe(offset + 1))
      clock.advance(20_000)
    }
    expect(slow.socket.destroyed).toBe(false)
    slow.socket.write(query.frame.subarray(3))
    expect((await result).rows).toEqual([
      [query.length],
    ])
  })

  it('ends the oldest message over the budget that trickles while it holds back others', { timeout: 30_000 }, async () => {
    const trickling = await connect()
    const waiting = await connect()
    const tricklingQuery = bigQuery(8 * MiB)
    trickling.socket.write(tricklingQuery.frame.subarray(0, 5 * MiB))
    await vi.waitFor(() => expect(budget.usedBytes).toBe(5 * MiB), { timeout: 10_000 })
    const waitingQuery = bigQuery(2 * MiB)
    const result = waiting.nextResult()
    waiting.socket.write(waitingQuery.frame)
    await vi.waitFor(() => expect(budget.usedBytes).toBeGreaterThan(5 * MiB), { timeout: 10_000 })
    const closed = new Promise<void>(resolve => trickling.socket.once('close', () => resolve()))
    // A byte every 10 s: never 30 s without data, but the others wait all along.
    for (let offset = 5 * MiB; offset < 5 * MiB + 2; offset++) {
      clock.advance(10_000)
      const before = budget.usedBytes
      trickling.socket.write(tricklingQuery.frame.subarray(offset, offset + 1))
      await vi.waitFor(() => expect(budget.usedBytes).toBe(before + 1))
    }
    expect(trickling.socket.destroyed).toBe(false)
    clock.advance(OVER_BUDGET_TIMEOUT_MS - 20_000)
    await closed
    expect(trickling.fatalCodes).toEqual(['08P01'])
    expect((await result).rows).toEqual([
      [waitingQuery.length],
    ])
  })

  it('ends a connection whose unfinished message stalls, and the one held back behind it goes on', { timeout: 30_000 }, async () => {
    const stalled = await connect()
    const waiting = await connect()
    const stalledQuery = bigQuery(8 * MiB)
    stalled.socket.write(stalledQuery.frame.subarray(0, 5 * MiB))
    await vi.waitFor(() => expect(budget.usedBytes).toBe(5 * MiB), { timeout: 10_000 })
    const waitingQuery = bigQuery(2 * MiB)
    const result = waiting.nextResult()
    waiting.socket.write(waitingQuery.frame)
    await vi.waitFor(() => expect(budget.usedBytes).toBeGreaterThan(5 * MiB), { timeout: 10_000 })
    const closed = new Promise<void>(resolve => stalled.socket.once('close', () => resolve()))
    clock.advance(PARTIAL_FRAME_TIMEOUT_MS - 1)
    expect(stalled.socket.destroyed).toBe(false)
    clock.advance(1)
    await closed
    expect(stalled.fatalCodes).toEqual(['08P01'])
    expect((await result).rows).toEqual([
      [waitingQuery.length],
    ])
  })
})
