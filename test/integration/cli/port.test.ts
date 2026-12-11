import { stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { findByPort } from '../../../src/home/index.ts'
import { killCliServers, runCli, startCli } from '../../helpers/cli.ts'
import { WireClient } from '../../helpers/wire.ts'

afterEach(killCliServers)

describe('cli: port', () => {
  it('prints `listening on port <n>` for --port 0 and serves on it', async () => {
    const server = await startCli(['--port', '0'])
    expect(server.port).toBeGreaterThan(0)
    expect(server.output.stdout).toMatch(new RegExp(`^listening on port ${server.port}$`, 'm'))
    const client = await WireClient.connect(server.port)
    try {
      expect((await client.query('SELECT 1')).rows).toEqual([
        ['1'],
      ])
    }
    finally {
      client.close()
    }
  })

  it('removes the CLI memory home after stopping by port', async () => {
    const server = await startCli(['--memory'])
    const info = await findByPort(server.port)
    if (!info?.homeDir) {
      throw new Error('memory home is not registered')
    }
    expect((await stat(info.homeDir)).isDirectory()).toBe(true)
    const stop = await runCli([
      'stop',
      '--port',
      String(server.port),
    ], {
      env: { SIDEGRES_PORT: '0' },
    })
    expect(stop.code).toBe(0)
    expect((await server.result).code).toBe(0)
    await expect(stat(info.homeDir)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await findByPort(server.port)).toBeNull()
  })

  it('starts on a free port when SIDEGRES_PORT is 0', async () => {
    const server = await startCli([], {
      env: { SIDEGRES_PORT: '0' },
    })
    expect(server.port).toBeGreaterThan(0)
    expect(await runCli([
      'status',
      '--port',
      String(server.port),
    ], {
      env: { SIDEGRES_PORT: 'invalid' },
    })).toMatchObject({ code: 0 })
  })

  it('exits 5 when the port is taken', async () => {
    const blocker = createServer()
    await new Promise<void>(resolve => blocker.listen(0, '127.0.0.1', resolve))
    try {
      const address = blocker.address()
      const port = typeof address === 'object' && address !== null
        ? address.port
        : 0
      const result = await runCli([
        'start',
        '--memory',
        '--port',
        String(port),
        '--host',
        '127.0.0.1',
        '--no-interactive',
      ])
      expect(result.code).toBe(5)
      expect(result.stderr).toMatch(/^error PORT_IN_USE: Cannot listen on 127\.0\.0\.1:\d+/)
      expect(result.stderr).toContain('--port')
    }
    finally {
      await new Promise(resolve => blocker.close(resolve))
    }
  })
})
