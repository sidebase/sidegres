import type { SidegresServer } from '../../../src/index.ts'
import type { SeedService } from '../../../src/seed/index.ts'
import { unlinkSync } from 'node:fs'
import { cp, mkdir, stat, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { join } from 'pathe'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { withServerOrOffline } from '../../../src/cli/runner.ts'
import { statusResultSchema } from '../../../src/control/index.ts'
import { readServerInfo } from '../../../src/home/index.ts'
import { createServer, localDir } from '../../../src/index.ts'
import { openOffline } from '../../../src/offline.ts'
import { WireClient } from '../../helpers/wire.ts'
import { tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('runner')
const servers: SidegresServer[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()))
})
afterAll(dirs.cleanup)

async function start(options: Parameters<typeof createServer>[0]) {
  const server = await createServer({
    port: 0,
    hosts: ['127.0.0.1'],
    ...options,
  })
  servers.push(server)
  return server
}

function target(homeDir: string, port?: number) {
  return {
    homeDir,
    offline: { dir: homeDir },
    ...(port === undefined
      ? {}
      : { port }),
  }
}

async function unexpected(): Promise<never> {
  throw new Error('unexpected mode')
}

async function countRows(server: SidegresServer, table: string) {
  const client = await WireClient.connect(server.port)
  try {
    return (await client.query(`SELECT count(*) FROM ${table}`)).rows
  }
  finally {
    client.close()
  }
}

describe('withServerOrOffline', () => {
  it('goes online for a live server.json and calls status', async () => {
    const homeDir = join(await dirs.create('online'), 'h')
    const server = await start({ dir: homeDir })
    const result = await withServerOrOffline(target(homeDir), {
      online: async online => statusResultSchema.parse(await online.call('status')),
      offline: unexpected,
    })
    expect(result).toEqual({
      ...await server.status(),
      server: { ...result.server },
    })
    expect(result.server).toMatchObject({ pid: process.pid, port: server.port })
  })

  it('recognizes a clean exit when the shutdown check races ownership removal', async () => {
    const homeDir = join(await dirs.create('shutdown-race'), 'h')
    await start({ dir: homeDir })
    let checkingShutdown = false
    const closed = await withServerOrOffline(target(homeDir), {
      online: (server) => {
        checkingShutdown = true
        return server.isClosed()
      },
    }, {
      isAlive: () => {
        if (!checkingShutdown) {
          return true
        }
        unlinkSync(join(homeDir, 'server.json'))
        return false
      },
    })
    expect(closed).toBe(true)
  })

  it('goes online for an in-memory server addressed by port', async () => {
    const server = await start({ dataDir: 'memory://' })
    const homeDir = join(await dirs.create('by-port'), 'h')
    const info = await withServerOrOffline(target(homeDir, server.port), {
      online: async online => online.info,
      offline: unexpected,
    })
    expect(info).toMatchObject({ port: server.port, mode: 'server' })
  })

  it('falls back to the home directory when the port has no registry entry', async () => {
    const homeDir = join(await dirs.create('port-fallback'), 'h')
    const server = await start({ dir: homeDir })
    const info = await withServerOrOffline(target(homeDir, server.port), {
      online: async online => online.info,
      offline: unexpected,
    })
    expect(info.port).toBe(server.port)
  })

  it('works offline under a home held with mode offline, then releases it', async () => {
    const homeDir = join(await dirs.create('offline'), 'h')
    await mkdir(homeDir, { recursive: true })
    await withServerOrOffline(target(homeDir), {
      online: unexpected,
      offline: async (offline) => {
        expect(await readServerInfo(homeDir)).toMatchObject({ mode: 'offline', pid: process.pid })
        const database = await offline.open()
        expect(await offline.open()).toBe(database)
        await database.query('CREATE TABLE t (id int); INSERT INTO t VALUES (1)')
      },
    })
    expect(await readServerInfo(homeDir)).toBeNull()
    const server = await start({ dir: homeDir })
    expect(await countRows(server, 't')).toEqual([
      ['1'],
    ])
  })

  it('offers a seed service on the offline transfer service and closes it first', { timeout: 90_000 }, async () => {
    const root = await dirs.create('offline-seed')
    const homeDir = join(root, 'h')
    await mkdir(homeDir, { recursive: true })
    await cp(join(import.meta.dirname, '../../fixtures/seed/basic'), join(root, 'testdata'), { recursive: true })
    const seed = localDir('./testdata', {
      params: { 'demo.target_date': '2026-06-03' },
    })
    let kept: SeedService | undefined
    await withServerOrOffline({
      homeDir,
      offline: { dir: homeDir, seed, configDir: root },
    }, {
      online: unexpected,
      offline: async (offline) => {
        const service = await offline.seed()
        expect(await offline.seed()).toBe(service)
        kept = service
        expect(await service.run()).toMatchObject({ operation: 'seed', tableCount: 2 })
      },
    })
    expect(await readServerInfo(homeDir)).toBeNull()
    expect((await kept?.status().catch((error: unknown) => error))).toMatchObject({ code: 'ABORTED' })
    const server = await start({ dir: homeDir })
    expect(await countRows(server, 'demo.item')).toEqual([
      ['3'],
    ])
  })

  it('throws NOT_RUNNING for a missing home instead of creating it', async () => {
    const homeDir = join(await dirs.create('missing'), 'h')
    const error = await withServerOrOffline(target(homeDir), { online: unexpected, offline: unexpected }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'NOT_RUNNING' })
  })

  it('without an offline handler throws NOT_RUNNING and never takes the home', async () => {
    const homeDir = join(await dirs.create('read-only'), 'h')
    await mkdir(homeDir, { recursive: true })
    const error = await withServerOrOffline(target(homeDir), { online: unexpected }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'NOT_RUNNING' })
    await expect(stat(join(homeDir, 'server.json'))).rejects.toThrow()
  })

  it('accepts the home server for --port only on a matching port', async () => {
    const homeDir = join(await dirs.create('port-match'), 'h')
    const server = await start({ dir: homeDir })
    const other = server.port === 65535
      ? 65534
      : server.port + 1
    const error = await withServerOrOffline(target(homeDir, other), { online: unexpected }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      code: 'NOT_RUNNING',
      details: { port: other, serverPort: server.port },
    })
    expect(String(error)).toContain(`port ${other}`)
    expect(String(error)).toContain(`port ${server.port}`)
    const info = await withServerOrOffline(target(homeDir, 0), {
      online: async online => online.info,
    })
    expect(info.port).toBe(server.port)
  })

  it('reports a home held by an offline command as busy, or HOME_IN_USE by default', async () => {
    const homeDir = join(await dirs.create('busy'), 'h')
    const session = await openOffline({ dir: homeDir })
    try {
      const holder = await withServerOrOffline(target(homeDir), {
        online: unexpected,
        offline: unexpected,
        busy: async info => info,
      })
      expect(holder).toMatchObject({ mode: 'offline', pid: process.pid })
      const error = await withServerOrOffline(target(homeDir), { online: unexpected, offline: unexpected }).catch((caught: unknown) => caught)
      expect(error).toMatchObject({
        code: 'HOME_IN_USE',
        details: { mode: 'offline' },
      })
    }
    finally {
      await session.close()
    }
  })
})

describe('openOffline', () => {
  it('keeps data written offline and blocks a server meanwhile', async () => {
    const homeDir = join(await dirs.create('session'), 'h')
    const session = await openOffline({ dir: homeDir })
    try {
      await session.database.query('CREATE TABLE kept (id int); INSERT INTO kept VALUES (7)')
      const error = await createServer({
        port: 0,
        hosts: ['127.0.0.1'],
        dir: homeDir,
      }).catch((caught: unknown) => caught)
      expect(error).toMatchObject({
        code: 'HOME_IN_USE',
        details: { mode: 'offline' },
      })
    }
    finally {
      await session.close()
    }
    const server = await start({ dir: homeDir })
    expect(await countRows(server, 'kept')).toEqual([
      ['1'],
    ])
  })

  it('refuses memory mode and another major, releasing the home', async () => {
    expect(await openOffline({ dataDir: 'memory://' }).catch((caught: unknown) => caught)).toMatchObject({ code: 'USAGE' })
    const homeDir = join(await dirs.create('major'), 'h')
    await mkdir(join(homeDir, 'data'), { recursive: true })
    await writeFile(join(homeDir, 'data', 'PG_VERSION'), '16')
    expect(await openOffline({ dir: homeDir }).catch((caught: unknown) => caught)).toMatchObject({ code: 'PG_MAJOR_MISMATCH' })
    expect(await readServerInfo(homeDir)).toBeNull()
  })
})
