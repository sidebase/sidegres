import type { SidegresError } from '../../../src/errors.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { describe, expect, it, vi } from 'vitest'
import { silentLogger } from '../../../src/logger.ts'
import { startTestServer } from '../../helpers/server.ts'
import { WireClient } from '../../helpers/wire.ts'

const reopen = vi.hoisted(() => {
  const state: { fail: boolean, gate: Promise<void> | null } = { fail: false, gate: null }
  return state
})

vi.mock('../../../src/database/index.ts', async (importOriginal) => {
  const database = await importOriginal<typeof import('../../../src/database/index.ts')>()
  const { EngineDisposalError } = await import('../../../src/errors.ts')
  return {
    ...database,
    createPGlite: async (...args: Parameters<typeof database.createPGlite>) => {
      // As on a full disk: the new engine fails to start, and so does its close.
      await reopen.gate
      if (reopen.fail)
        throw new EngineDisposalError(new Error('PGlite failed to initialize properly'), new Error('No space left on device'))
      return database.createPGlite(...args)
    },
  }
})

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

describe('server: reopening the database fails', () => {
  it('answers a client that connects while the database reopens', { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sidegres-reopening-'))
    const onFatal = vi.fn<(error: SidegresError) => void>()
    const server = await startTestServer({
      dir,
      dataDir: join(dir, 'data'),
      logger: silentLogger,
      onFatal,
    })
    const gate = Promise.withResolvers<void>()
    try {
      const client = await WireClient.connect(server.port)
      reopen.gate = gate.promise
      expect((await client.query(KILL_ENGINE)).errors).toHaveLength(1)
      const waiting = await WireClient.connect(server.port)
      const answer = waiting.query('select 1')
      gate.resolve()
      expect((await answer).rows).toEqual([
        ['1'],
      ])
      expect(onFatal).not.toHaveBeenCalled()
    }
    finally {
      gate.resolve()
      reopen.gate = null
      await server.close().catch(() => {})
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('shuts down and closes the listener when the new engine cannot even be closed', { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sidegres-reopen-fails-'))
    const onFatal = vi.fn<(error: SidegresError) => void>()
    const server = await startTestServer({
      dir,
      dataDir: join(dir, 'data'),
      logger: silentLogger,
      onFatal,
    })
    try {
      const client = await WireClient.connect(server.port)
      reopen.fail = true
      expect((await client.query(KILL_ENGINE)).errors).toHaveLength(1)
      await vi.waitFor(() => expect(onFatal).toHaveBeenCalledOnce(), { timeout: 20_000 })
      // What `sidegres start` does on onFatal: it must finish, then exit.
      await server.close().catch(() => {})
      expect(await refused(server.port)).toBe(true)
    }
    finally {
      reopen.fail = false
      await server.close().catch(() => {})
      await rm(dir, { recursive: true, force: true })
    }
  })
})
