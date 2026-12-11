import { Buffer } from 'node:buffer'
import net from 'node:net'
import { describe, expect, it } from 'vitest'
import { CANCEL_REQUEST_CODE, int32, sync, TransactionStatus } from '../../../src/protocol/index.ts'
import { TEST_BORROW_AFTER_MS } from '../../helpers/server.ts'
import { bindAndExecute, parse, track } from '../../helpers/wire.ts'
import { useTestServer, waitForWaiting } from './context.ts'

describe('server: CancelRequest', () => {
  const { server, connect } = useTestServer()

  /** Sends a CancelRequest on a connection of its own, like libpq; the server closes it without an answer. */
  async function cancel(processId: number, secretKey: number) {
    const socket = net.connect({ port: server().port, host: '127.0.0.1' })
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
    socket.on('error', () => {})
    socket.write(Buffer.concat([
      int32(16),
      int32(CANCEL_REQUEST_CODE),
      int32(processId),
      int32(secretKey),
    ]))
    await closed
  }

  async function holder() {
    const client = await connect()
    await client.query('BEGIN')
    // Temp tables outlive connections: all of them share PGlite's one session.
    const held = await client.query('CREATE TEMP TABLE IF NOT EXISTS held (id int); TRUNCATE held; INSERT INTO held VALUES (1)')
    expect(held.status).toBe(TransactionStatus.InTransaction)
    return client
  }

  it('cancels a query waiting for the database lock with 57014; both sessions go on', async () => {
    const owner = await holder()
    const waiter = await connect()
    const waiting = waiter.query('SELECT 42')
    await waitForWaiting(server(), 1)
    await cancel(waiter.processId, waiter.secretKey ?? 0)
    expect(await waiting).toEqual({
      rows: [],
      errors: ['canceling statement due to user request'],
      status: TransactionStatus.Idle,
    })
    expect(waiter.errorCodes).toEqual(['57014'])
    await waitForWaiting(server(), 0)
    expect((await owner.query('SELECT count(*) FROM held')).rows).toEqual([
      ['1'],
    ])
    await owner.query('COMMIT')
    expect((await waiter.query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
  })

  it('ignores a CancelRequest with the wrong key or for another connection', async () => {
    const owner = await holder()
    const waiter = await connect()
    const waiting = waiter.query('SELECT 42')
    const state = track(waiting)
    await waitForWaiting(server(), 1)
    await cancel(waiter.processId, (waiter.secretKey ?? 0) ^ 1)
    await cancel(owner.processId, waiter.secretKey ?? 0)
    expect(state.settled).toBe(false)
    await owner.query('COMMIT')
    expect((await waiting).rows).toEqual([
      ['42'],
    ])
  })

  it('cancels an extended batch waiting for the lock and answers its Sync without waiting again', async () => {
    const owner = await holder()
    const waiter = await connect()
    const waiting = waiter.send(Buffer.concat([
      parse('', 'SELECT 42'),
      bindAndExecute(''),
      sync(),
    ]))
    await waitForWaiting(server(), 1)
    await cancel(waiter.processId, waiter.secretKey ?? 0)
    const result = await waiting
    expect(result.errors).toEqual(['canceling statement due to user request'])
    expect(result.status).toBe(TransactionStatus.Idle)
    // Answered while the owner still holds the lock.
    expect((await server().status()).lock.owner).toContain(`#${owner.processId}`)
    await owner.query('COMMIT')
    expect((await waiter.query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
  })

  it('grants no loan after the borrow delay to a batch canceled while it waited', async () => {
    const owner = await holder()
    const waiter = await connect()
    const waiting = waiter.send(Buffer.concat([
      parse('', 'SELECT 42'),
      bindAndExecute(''),
      sync(),
    ]))
    await waitForWaiting(server(), 1)
    await cancel(waiter.processId, waiter.secretKey ?? 0)
    expect((await waiting).errors).toEqual(['canceling statement due to user request'])
    // Past the moment the waiter would have borrowed the owner's transaction.
    await new Promise(resolve => setTimeout(resolve, TEST_BORROW_AFTER_MS + 300))
    const status = await server().status()
    expect(status.lock.owner).toContain(`#${owner.processId}`)
    expect(status.lock.waiting).toBe(0)
    expect(await owner.query('SELECT count(*) FROM held')).toEqual({
      rows: [
        ['1'],
      ],
      errors: [],
      status: TransactionStatus.InTransaction,
    })
    // A new statement of the waiter still borrows after the delay, and sees the owner's row.
    expect((await waiter.query('SELECT 7')).rows).toEqual([
      ['7'],
    ])
    await owner.query('COMMIT')
    expect((await waiter.query('SELECT 1')).status).toBe(TransactionStatus.Idle)
  })
})
