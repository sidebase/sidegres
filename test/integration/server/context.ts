import type { SidegresServer } from '../../../src/index.ts'
import { afterAll, afterEach, beforeAll } from 'vitest'
import { startTestServer, TEST_BORROW_AFTER_MS, waitForStatus } from '../../helpers/server.ts'
import { WireClient } from '../../helpers/wire.ts'

export const USERS_TABLE_SQL = 'CREATE TABLE users (id serial PRIMARY KEY, name text NOT NULL)'

/** One in-process server per test file with a `users` table that is emptied after each test. */
export function useTestServer() {
  let current: SidegresServer | null = null
  const clients: WireClient[] = []

  function server() {
    if (!current) {
      throw new Error('server not started')
    }
    return current
  }

  async function connect(database?: string, applicationName?: string) {
    const client = await WireClient.connect(server().port, database, applicationName)
    clients.push(client)
    return client
  }

  beforeAll(async () => {
    current = await startTestServer()
    const setup = await WireClient.connect(current.port)
    await setup.query(USERS_TABLE_SQL)
    setup.close()
  })

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      client.close()
    }
    const cleanup = await WireClient.connect(server().port)
    await cleanup.query('TRUNCATE users')
    cleanup.close()
  })

  afterAll(async () => {
    await current?.close()
  })

  return { server, connect }
}

/** Waits until `count` connections wait for the lock. */
export function waitForWaiting(server: SidegresServer, count: number) {
  return waitForStatus(server, (status) => {
    if (status.lock.waiting !== count)
      throw new Error(`waiting ${status.lock.waiting}, expected ${count}`)
  })
}

/** Waits until one connection has waited for the current owner well past the borrow threshold without borrowing. */
export function waitPastBorrowThreshold(server: SidegresServer) {
  return waitForStatus(server, (status) => {
    if (status.lock.waiting !== 1 || status.lock.heldMs <= TEST_BORROW_AFTER_MS + 400)
      throw new Error(`waiting ${status.lock.waiting}, held ${status.lock.heldMs} ms`)
  })
}

/** Waits until the current owner has held the lock `ms` longer than now: a clock for "nothing happened meanwhile". */
export async function waitForLockHeldLonger(server: SidegresServer, ms: number) {
  const start = (await server.status()).lock.heldMs
  await waitForStatus(server, (status) => {
    if (status.lock.heldMs < start + ms)
      throw new Error(`held ${status.lock.heldMs} ms, waiting for ${start + ms} ms`)
  })
}
