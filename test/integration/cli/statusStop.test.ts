import { watch } from 'node:fs'
import { cp, mkdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { killCliServers, runCli, startCli } from '../../helpers/cli.ts'
import { tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('status-stop')
afterEach(killCliServers)
afterAll(dirs.cleanup)

describe('cli: status and stop', () => {
  it('reaches an in-memory server with --port', async () => {
    const server = await startCli()
    const pid = server.child.pid
    const status = await runCli([
      'status',
      '--port',
      String(server.port),
      '--json',
    ])
    expect(status.code).toBe(0)
    expect(JSON.parse(status.stdout)).toMatchObject({
      running: true,
      server: { pid, port: server.port, mode: 'server' },
      connections: [],
      snapshots: [],
    })

    const stop = await runCli([
      'stop',
      '--port',
      String(server.port),
    ])
    expect(stop).toMatchObject({ code: 0, stdout: `stopped (pid ${pid})\n` })
    expect((await server.result).code).toBe(0)

    const after = await runCli([
      'status',
      '--port',
      String(server.port),
      '--json',
    ])
    expect(after.code).toBe(1)
    expect(JSON.parse(after.stdout)).toEqual({ running: false, capture: null, snapshots: [] })
  })

  it('includes the seed in text and --json', { timeout: 90_000 }, async () => {
    const cwd = await dirs.create('seed')
    await cp(join(import.meta.dirname, '../../fixtures/seed/basic'), join(cwd, 'testdata'), { recursive: true })
    await writeFile(join(cwd, 'sidegres.config.mjs'), [
      `import { defineConfig, localDir } from '@sidebase/sidegres'`,
      `export default defineConfig({ seed: localDir('./testdata') })`,
    ].join('\n'))
    const server = await startCli([], { cwd })
    const json = await runCli([
      'status',
      '--port',
      String(server.port),
      '--json',
    ], { cwd })
    expect(json.code).toBe(0)
    expect(JSON.parse(json.stdout)).toMatchObject({
      running: true,
      seed: {
        label: 'local:./testdata',
        version: 'v2026.01.05-test',
        stale: false,
        params: { 'demo.target_date': null },
        startupError: null,
      },
    })
    const text = await runCli([
      'status',
      '--port',
      String(server.port),
    ], { cwd })
    expect(text.stdout).toContain('  seed       local:./testdata v2026.01.05-test\n')
    expect(text.stdout).toContain('             params demo.target_date = (default)\n')
  })

  it('reaches a server through its home directory', async () => {
    const dir = join(await dirs.create('home'), 'h')
    const server = await startCli(['--dir', dir])
    const status = await runCli(['status', '--dir', dir])
    expect(status.code).toBe(0)
    expect(status.stdout).toContain(`running  ·  pid ${server.child.pid}`)
    expect(status.stdout).toContain(`postgres://postgres@localhost:${server.port}/postgres`)

    expect((await runCli([
      'stop',
      '--dir',
      dir,
      '--timeout',
      '20000',
    ])).code).toBe(0)
    expect((await server.result).code).toBe(0)
  })

  it('never takes the home of a stopped server, so start succeeds while status polls', async () => {
    const dir = join(await dirs.create('poll'), 'h')
    await mkdir(dir, { recursive: true })
    for (const command of ['status', 'stop']) {
      expect((await runCli([command, '--dir', dir])).code).toBe(1)
      await expect(stat(join(dir, 'server.json'))).rejects.toThrow()
    }
    const polling = { active: true, runs: 0 }
    const poll = (async () => {
      while (polling.active) {
        await runCli(['status', '--dir', dir])
        polling.runs++
      }
    })()
    try {
      const server = await startCli(['--dir', dir])
      expect((await runCli(['status', '--dir', dir])).code).toBe(0)
      server.child.kill('SIGTERM')
      expect((await server.result).code).toBe(0)
    }
    finally {
      polling.active = false
      await poll
    }
    expect(polling.runs).toBeGreaterThan(0)
  })

  it('stop never takes the home: no server.json appears, and start succeeds while stop loops', async () => {
    const dir = join(await dirs.create('stop-loop'), 'h')
    await mkdir(dir, { recursive: true })
    const touched: string[] = []
    const watcher = watch(dir, (_event, name) => {
      if (name !== null) {
        touched.push(name)
      }
    })
    try {
      for (let run = 0; run < 3; run++) {
        expect((await runCli(['stop', '--dir', dir])).code).toBe(1)
      }
      expect(touched.filter(name => name.startsWith('server.json'))).toEqual([])
    }
    finally {
      watcher.close()
    }

    const looping = { active: true, runs: 0 }
    const loop = (async () => {
      while (looping.active) {
        await runCli([
          'stop',
          '--dir',
          dir,
          '--timeout',
          '20000',
        ])
        looping.runs++
      }
    })()
    try {
      const server = await startCli(['--dir', dir])
      expect(server.port).toBeGreaterThan(0)
      looping.active = false
      await loop
      // The loop may have stopped it; either way it started and exits cleanly.
      server.child.kill('SIGTERM')
      expect((await server.result).code).toBe(0)
    }
    finally {
      looping.active = false
      await loop
    }
    expect(looping.runs).toBeGreaterThan(0)
  })

  it('reports a missing server: status exit 1, stop NOT_RUNNING exit 1', async () => {
    const dir = join(await dirs.create('none'), 'h')
    const status = await runCli(['status', '--dir', dir])
    expect(status).toMatchObject({ code: 1, stdout: `not running (no server holds ${dir})\n` })
    const stop = await runCli(['stop', '--dir', dir])
    expect(stop.code).toBe(1)
    expect(stop.stderr).toMatch(/^error NOT_RUNNING: /)
  })
})
