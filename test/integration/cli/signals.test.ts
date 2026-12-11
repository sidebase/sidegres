import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { join } from 'pathe'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { callControl } from '../../../src/control/index.ts'
import { readServerInfo } from '../../../src/home/index.ts'
import { simpleQuery } from '../../../src/protocol/messages.ts'
import { killCliServers, runCli, startCli } from '../../helpers/cli.ts'
import { WireClient } from '../../helpers/wire.ts'
import { tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('cli-signals')
const tmpDirs: string[] = []
afterEach(killCliServers)
afterAll(async () => {
  await dirs.cleanup()
  await Promise.all(tmpDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

const NESTED_SOCKET_BYTES = '/sig-000000/sidegres/000000000000.sock'.length
const MAX_SOCKET_BYTES = 90

/** The test TMPDIR, or the machine's when nesting under it would bring the socket path near the limit (about 104 bytes). */
function tmpRoot() {
  const root = tmpdir()
  if (Buffer.byteLength(root) + NESTED_SOCKET_BYTES <= MAX_SOCKET_BYTES) {
    return root
  }
  return process.env.SIDEGRES_TEST_SYSTEM_TMPDIR ?? root
}

/** A TMPDIR of its own, short enough for socket paths, so leftovers are attributable. */
async function ownTmpDir() {
  const dir = await mkdtemp(join(tmpRoot(), 'sig-'))
  tmpDirs.push(dir)
  return dir
}

describe('cli: signals and cleanup', () => {
  it('sIGTERM exits 0 and removes server.json, the health file and the socket', async () => {
    const root = await dirs.create('term')
    const dir = join(root, 'h')
    const healthFile = join(root, 'healthy')
    const server = await startCli([
      '--dir',
      dir,
      '--health-file',
      healthFile,
    ])
    const info = await readServerInfo(dir)
    expect(info).toMatchObject({ pid: server.child.pid, port: server.port })
    expect(existsSync(healthFile)).toBe(true)
    expect(existsSync(info?.controlSocket ?? '')).toBe(true)

    server.child.kill('SIGTERM')
    const result = await server.result
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('SIGTERM received, shutting down')
    expect(await readServerInfo(dir)).toBeNull()
    expect(existsSync(healthFile)).toBe(false)
    expect(existsSync(info?.controlSocket ?? '')).toBe(false)
  })

  it('sIGTERM on a memory server removes its temp home, registry entry and socket', async () => {
    const tmp = await ownTmpDir()
    const server = await startCli([], {
      env: { TMPDIR: tmp },
    })
    const before = await readdir(tmp)
    expect(before.filter(name => name.startsWith('sidegres-'))).toHaveLength(1)
    expect(await readdir(join(tmp, 'sidegres'))).toEqual(expect.arrayContaining([
      `${server.port}.json`,
      expect.stringMatching(/\.sock$/),
    ]))

    server.child.kill('SIGTERM')
    expect((await server.result).code).toBe(0)
    expect((await readdir(tmp)).filter(name => name.startsWith('sidegres-'))).toEqual([])
    expect(await readdir(join(tmp, 'sidegres'))).toEqual([])
  })

  it('a second signal while shutdown is still closing exits 1', async () => {
    const server = await startCli()
    const client = await WireClient.connect(server.port)
    try {
      await client.query('BEGIN')
      // A peer that stops reading a large result keeps its connection from closing for the terminate grace period.
      const firstChunk = once(client.socket, 'data')
      client.socket.write(simpleQuery(`SELECT repeat('x', 1000000) FROM generate_series(1, 32)`))
      await firstChunk
      client.socket.pause()

      server.child.kill('SIGTERM')
      await vi.waitFor(() => expect(server.output.stdout).toContain('SIGTERM received, shutting down'), { timeout: 10_000, interval: 10 })
      server.child.kill('SIGINT')
      expect((await server.result).code).toBe(1)
    }
    finally {
      client.close()
    }
  })

  describe('one SIGTERM ends the server while connections are busy', () => {
    const SLEEP_SECONDS = 3
    const EXIT_BUDGET_MS = SLEEP_SECONDS * 1000 + 10_000

    async function expectExitAfterSigterm(server: Awaited<ReturnType<typeof startCli>>) {
      const started = performance.now()
      server.child.kill('SIGTERM')
      const result = await server.result
      expect(result.code).toBe(0)
      expect(performance.now() - started).toBeLessThan(EXIT_BUDGET_MS)
    }

    it('during a running statement with another connection waiting for the lock', { timeout: 30_000 }, async () => {
      const server = await startCli()
      const sleeper = await WireClient.connect(server.port)
      const waiter = await WireClient.connect(server.port)
      try {
        sleeper.socket.write(simpleQuery(`SELECT pg_sleep(${SLEEP_SECONDS})`))
        waiter.socket.write(simpleQuery('SELECT 1'))
        await expectExitAfterSigterm(server)
      }
      finally {
        sleeper.close()
        waiter.close()
      }
    })

    it('with an idle open transaction and another connection waiting for the lock', { timeout: 30_000 }, async () => {
      const server = await startCli()
      const owner = await WireClient.connect(server.port)
      const waiter = await WireClient.connect(server.port)
      try {
        await owner.query('BEGIN')
        waiter.socket.write(simpleQuery('SELECT 1'))
        await expectExitAfterSigterm(server)
      }
      finally {
        owner.close()
        waiter.close()
      }
    })

    it('with a peer that stopped reading a large result', { timeout: 30_000 }, async () => {
      const server = await startCli()
      const client = await WireClient.connect(server.port)
      try {
        await client.query('BEGIN')
        const firstChunk = once(client.socket, 'data')
        client.socket.write(simpleQuery(`SELECT repeat('x', 1000000) FROM generate_series(1, 32)`))
        await firstChunk
        client.socket.pause()
        await expectExitAfterSigterm(server)
      }
      finally {
        client.close()
      }
    })
  })

  it('a shutdown control request exits 0 like a signal', async () => {
    const dir = join(await dirs.create('control'), 'h')
    const server = await startCli(['--dir', dir])
    const info = await readServerInfo(dir)
    expect(await callControl(info?.controlSocket ?? '', 'shutdown')).toEqual({ stopping: true })
    expect((await server.result).code).toBe(0)
    expect(await readServerInfo(dir)).toBeNull()
  })

  it('closes client connections on shutdown', async () => {
    const server = await startCli()
    const client = await WireClient.connect(server.port)
    try {
      await client.query('BEGIN')
      expect((await runCli([
        'stop',
        '--port',
        String(server.port),
      ])).code).toBe(0)
      expect((await server.result).code).toBe(0)
    }
    finally {
      client.close()
    }
  })
})
