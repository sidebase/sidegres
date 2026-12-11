import type { SidegresServer } from '../../../src/index.ts'
import type { Logger } from '../../../src/logger.ts'
import pg from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { startTestServer, waitForStatus } from '../../helpers/server.ts'

const servers: SidegresServer[] = []
const clients: pg.Client[] = []

afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.end().catch(() => {})))
  await Promise.all(servers.splice(0).map(server => server.close()))
})

function recordingLogger() {
  const warnings: string[] = []
  const noop = () => {}
  const logger: Logger = {
    debug: noop,
    info: noop,
    warn: (message: string) => {
      warnings.push(message)
    },
    error: noop,
  }
  return { logger, warnings }
}

async function serverWithOpenTransaction() {
  const { logger, warnings } = recordingLogger()
  const server = await startTestServer({ logger })
  servers.push(server)
  const client = new pg.Client({ connectionString: server.url })
  client.on('error', () => {})
  clients.push(client)
  await client.connect()
  await client.query('BEGIN')
  await client.query('SELECT 1')
  return { server, warnings }
}

describe('transfer waiting for a connection', () => {
  it('close() aborts a transfer blocked by an open transaction, and the server closes', async () => {
    const { server, warnings } = await serverWithOpenTransaction()
    let ran = false
    const running = server.transfer.run('test', {}, async () => {
      ran = true
    })
    running.catch(() => {})
    await waitForStatus(server, (status) => {
      expect(status.lock.waitingInternal).toEqual(['transfer'])
      expect(status.lock.waiting).toBe(0)
    })
    expect(warnings).toEqual([
      expect.stringMatching(/^\[transfer\] waiting for #1 .*SELECT \?/),
    ])

    await server.transfer.close()
    await expect(running).rejects.toMatchObject({ code: 'ABORTED' })
    expect(ran).toBe(false)
    expect((await server.status()).lock).toMatchObject({ owner: '#1', waitingInternal: [] })

    servers.splice(0)
    await server.close()
  })

  it('a caller abort removes the waiting transfer and frees the service', async () => {
    const { server } = await serverWithOpenTransaction()
    const controller = new AbortController()
    const running = server.transfer.run('test', { signal: controller.signal }, async () => {})
    running.catch(() => {})
    await waitForStatus(server, status => expect(status.lock.waitingInternal).toEqual(['transfer']))
    controller.abort()
    await expect(running).rejects.toMatchObject({ code: 'ABORTED' })
    expect(server.transfer.busy).toBe(false)
    expect((await server.status()).lock.waitingInternal).toEqual([])
  })

  it('server.close() completes while a transfer waits', async () => {
    const { server } = await serverWithOpenTransaction()
    const running = server.transfer.run('test', {}, async () => {})
    running.catch(() => {})
    await waitForStatus(server, status => expect(status.lock.waitingInternal).toEqual(['transfer']))
    servers.splice(0)
    await server.close()
    await expect(running).rejects.toMatchObject({ code: 'ABORTED' })
  })
})
