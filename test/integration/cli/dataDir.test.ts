import { mkdir, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { killCliServers, runCli, startCli } from '../../helpers/cli.ts'
import { WireClient } from '../../helpers/wire.ts'
import { tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('cli-data')
afterEach(killCliServers)
afterAll(dirs.cleanup)

const WAL_SEGMENT = /^[0-9A-F]{24}$/

async function walMtime(dataDir: string) {
  const walDir = join(dataDir, 'pg_wal')
  const names = (await readdir(walDir)).filter(name => WAL_SEGMENT.test(name))
  return Math.max(0, ...await Promise.all(names.map(async name => (await stat(join(walDir, name))).mtimeMs)))
}

describe('cli: data directory', () => {
  it('exits 4 for a data directory of another Postgres major', async () => {
    const dir = join(await dirs.create('major'), 'h')
    await mkdir(join(dir, 'data'), { recursive: true })
    await writeFile(join(dir, 'data', 'PG_VERSION'), '16\n')
    const result = await runCli([
      'start',
      '--dir',
      dir,
      '--port',
      '0',
      '--host',
      '127.0.0.1',
      '--no-interactive',
    ])
    expect(result.code).toBe(4)
    expect(result.stderr).toMatch(/^error PG_MAJOR_MISMATCH/)
    expect(result.stderr).toContain('sidegres upgrade')
  })

  it('keeps data flushed before kill -9 and starts again on the same home', async () => {
    const dir = join(await dirs.create('killed'), 'h')
    const dataDir = join(dir, 'data')
    const first = await startCli(['--dir', dir, '--no-sync-commit'])
    const client = await WireClient.connect(first.port)
    try {
      await client.query('CREATE TABLE posts (id int)')
      await client.query('INSERT INTO posts VALUES (1)')
      // With no open transaction, the next periodic WAL flush covers the INSERT.
      const before = await walMtime(dataDir)
      await vi.waitFor(async () => {
        await client.query('SELECT 1')
        expect(await walMtime(dataDir)).not.toBe(before)
      }, { timeout: 10_000, interval: 100 })
    }
    finally {
      client.close()
    }
    first.child.kill('SIGKILL')
    expect((await first.result).signal).toBe('SIGKILL')

    const second = await startCli(['--dir', dir, '--no-sync-commit'])
    const reader = await WireClient.connect(second.port)
    try {
      expect((await reader.query('SELECT count(*) FROM posts')).rows).toEqual([
        ['1'],
      ])
    }
    finally {
      reader.close()
    }
  }, 60_000)
})
