import type { SidegresError } from '../../../src/errors.ts'
import type { Logger } from '../../../src/logger.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { describe, expect, it, vi } from 'vitest'
import { startTestServer } from '../../helpers/server.ts'
import { WireClient } from '../../helpers/wire.ts'

// Concatenated SQL no guard can see: this ends the PGlite engine.
const KILL_ENGINE = `DO $$ BEGIN EXECUTE 'copy (select 1) to ' || 'program ''id'''; END $$`

function refused(port: number) {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    socket.once('connect', () => {
      socket.destroy()
      resolve(false)
    })
    socket.once('error', () => resolve(true))
  })
}

function recordingLogger() {
  const errors: string[] = []
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: (...parts: unknown[]) => {
      errors.push(parts.map(String).join(' '))
    },
  }
  return { logger, errors }
}

describe('server: the PGlite engine exits', () => {
  it('reports it once, then fails queries instead of hanging', { timeout: 20_000 }, async () => {
    const { logger, errors } = recordingLogger()
    const onFatal = vi.fn<(error: SidegresError) => void>()
    const server = await startTestServer({ logger, onFatal })
    try {
      const client = await WireClient.connect(server.port)
      const result = await client.query(KILL_ENGINE)
      // Without the `pglite:` mark other engine errors carry.
      expect(result.errors).toEqual([
        expect.stringMatching(/^PGlite stopped/),
      ])
      expect(onFatal).toHaveBeenCalledOnce()
      expect(onFatal).toHaveBeenCalledWith(expect.objectContaining({ code: 'PGLITE_EXITED' }))
      expect(errors).toContainEqual(expect.stringMatching(/^PGlite stopped.*Shutting down\.$/))
      const other = await WireClient.connect(server.port)
      expect((await other.query('SELECT 1')).errors).toEqual([
        expect.stringMatching(/^PGlite stopped/),
      ])
      client.close()
      other.close()
      expect(onFatal).toHaveBeenCalledOnce()
    }
    finally {
      await server.close()
    }
    expect(errors.filter(line => line.includes('WAL flush failed') || line.includes('cleanup failed'))).toEqual([])
  })

  it('closes the server by default', { timeout: 20_000 }, async () => {
    const { logger } = recordingLogger()
    const server = await startTestServer({ logger })
    const client = await WireClient.connect(server.port)
    await client.query(KILL_ENGINE)
    client.close()
    await vi.waitFor(async () => {
      expect(await refused(server.port)).toBe(true)
    }, { timeout: 10_000, interval: 50 })
    await server.close()
  })

  it('reopens a disk database: committed data stays, clients reconnect', { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sidegres-exit-disk-'))
    const { logger, errors } = recordingLogger()
    const onFatal = vi.fn()
    const server = await startTestServer({
      dir,
      dataDir: join(dir, 'data'),
      logger,
      onFatal,
    })
    try {
      const client = await WireClient.connect(server.port)
      await client.query('create table kept (x int); insert into kept values (1)')
      const killed = await client.query(KILL_ENGINE)
      expect(killed.errors).toHaveLength(1)
      await vi.waitFor(async () => {
        const next = await WireClient.connect(server.port)
        const result = await next.query('select count(*) from kept')
        next.close()
        expect(result.rows).toEqual([
          ['1'],
        ])
      }, { timeout: 20_000, interval: 200 })
      expect(onFatal).not.toHaveBeenCalled()
      expect(errors).toContainEqual(expect.stringMatching(/^PGlite stopped.*Reopening the database from /))
      client.close()
      // Uncommitted work is gone, and its connection is closed with 57P01.
      const open = await WireClient.connect(server.port)
      await open.query('begin; insert into kept values (2)')
      await open.query(KILL_ENGINE)
      await vi.waitFor(() => expect(open.errorCodes).toContain('57P01'), { timeout: 10_000 })
      await vi.waitFor(async () => {
        const next = await WireClient.connect(server.port)
        const result = await next.query('select count(*) from kept')
        next.close()
        expect(result.rows).toEqual([
          ['1'],
        ])
      }, { timeout: 20_000, interval: 200 })
    }
    finally {
      await server.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  // Each kill is a lost answer (PGlite swallows the exit): it does not count against the 3 a minute for crash loops,
  // only against the 5 reopens per process.
  it('reopens a disk database after 5 lost answers within a minute, and shuts down on the 6th', { timeout: 150_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sidegres-exit-loop-'))
    const { logger, errors } = recordingLogger()
    const onFatal = vi.fn()
    const server = await startTestServer({
      dir,
      dataDir: join(dir, 'data'),
      logger,
      onFatal,
    })
    try {
      for (let exit = 0; exit < 6; exit++) {
        // Reopened: a fresh connection runs queries again.
        await vi.waitFor(async () => {
          const probe = await WireClient.connect(server.port)
          const result = await probe.query('select 1')
          probe.close()
          expect(result.rows).toEqual([
            ['1'],
          ])
        }, { timeout: 20_000, interval: 200 })
        expect(onFatal).not.toHaveBeenCalled()
        const client = await WireClient.connect(server.port)
        expect((await client.query(KILL_ENGINE)).errors).toHaveLength(1)
        client.close()
      }
      await vi.waitFor(() => expect(onFatal).toHaveBeenCalledOnce(), { timeout: 10_000 })
      expect(errors.filter(line => line.includes('Reopening the database from'))).toHaveLength(5)
      expect(errors).toContainEqual(expect.stringMatching(/reopened 5 times already/))
    }
    finally {
      await server.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
