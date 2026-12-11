import type { Logger } from '../../../src/logger.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { describe, expect, it, vi } from 'vitest'
import { startTestServer } from '../../helpers/server.ts'
import { WireClient } from '../../helpers/wire.ts'

const disk = vi.hoisted(() => ({ full: false }))

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    statfsSync: (path: string) => disk.full
      ? { bavail: 1, bsize: 4096 }
      : fs.statfsSync(path),
  }
})

// Concatenated SQL no guard can see: this ends the PGlite engine, as a failed write on a full disk does.
const KILL_ENGINE = `DO $$ BEGIN EXECUTE 'copy (select 1) to ' || 'program ''id'''; END $$`

describe('server: the disk is full when the engine stops', () => {
  it('answers 53100 naming the disk, then reopens', { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sidegres-disk-full-'))
    const errors: string[] = []
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (...parts: unknown[]) => {
        errors.push(parts.map(String).join(' '))
      },
    }
    const onFatal = vi.fn()
    const server = await startTestServer({
      dir,
      dataDir: join(dir, 'data'),
      logger,
      onFatal,
    })
    try {
      const client = await WireClient.connect(server.port)
      disk.full = true
      const result = await client.query(KILL_ENGINE)
      expect(result.errors).toEqual([
        expect.stringMatching(/^PGlite stopped; the disk holding .* is full \(0 MB free\)$/),
      ])
      expect(client.errorCodes[0]).toBe('53100')
      disk.full = false
      // A disk server reopens by itself; clients are not told to restart it.
      await vi.waitFor(async () => {
        const next = await WireClient.connect(server.port)
        const answer = await next.query('select 1')
        next.close()
        expect(answer.rows).toEqual([
          ['1'],
        ])
      }, { timeout: 20_000, interval: 200 })
      expect(onFatal).not.toHaveBeenCalled()
      expect(errors.join('\n')).not.toContain('start the server again')
    }
    finally {
      disk.full = false
      await server.close().catch(() => {})
      await rm(dir, { recursive: true, force: true })
    }
  })
})
