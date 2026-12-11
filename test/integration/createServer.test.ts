import type { SidegresServer } from '../../src/index.ts'
import type { Logger } from '../../src/logger.ts'
import { Buffer } from 'node:buffer'
import { access, cp } from 'node:fs/promises'
import net from 'node:net'
import { join } from 'pathe'
import pg from 'pg'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { callControl } from '../../src/control/index.ts'
import { controlSocketPath, swapPaths } from '../../src/home/index.ts'
import { createServer, defineSeed, localDir, SidegresError } from '../../src/index.ts'
import { CANCEL_REQUEST_CODE, int32, simpleQuery, SSL_REQUEST_CODE } from '../../src/protocol/index.ts'
import { startupPacket } from '../unit/protocol/helpers.ts'
import { tempDirs } from './home/helpers.ts'

/** Just above the socket buffers, so part of the response is still queued when the server terminates. */
const SLOW_READER_MB = 6

const servers: SidegresServer[] = []
const clients: pg.Client[] = []
const dirs = tempDirs('server-shadow')

afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.end().catch(() => {})))
  await Promise.all(servers.splice(0).map(server => server.close()))
})

afterAll(dirs.cleanup)

async function start(options: Parameters<typeof createServer>[0] = {}) {
  const server = await createServer({
    dataDir: 'memory://',
    port: 0,
    hosts: ['127.0.0.1'],
    ...options,
  })
  servers.push(server)
  return server
}

async function connect(url: string) {
  const client = new pg.Client({ connectionString: url })
  client.on('error', () => {})
  clients.push(client)
  await client.connect()
  return client
}

function recordingLogger() {
  const warnings: string[] = []
  const noop = () => {}
  const logger: Logger = {
    debug: noop,
    info: noop,
    warn: (message: string, ...args: unknown[]) => {
      warnings.push([message, ...args].join(' '))
    },
    error: noop,
  }
  return { logger, warnings }
}

/** Sends `packet` on a raw socket and collects what comes back until the server closes or `bytes` arrived. */
function rawExchange(port: number, packet: Buffer, bytes: number) {
  return new Promise<{ data: Buffer, closed: boolean }>((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1')
    let data = Buffer.alloc(0)
    socket.on('connect', () => socket.write(packet))
    socket.on('data', (chunk) => {
      data = Buffer.concat([data, chunk])
      if (data.length >= bytes) {
        socket.destroy()
        resolve({ data, closed: false })
      }
    })
    socket.on('close', () => resolve({ data, closed: true }))
    socket.on('error', reject)
  })
}

describe('createServer', () => {
  it('listens on a free port, serves queries and reports status', async () => {
    const server = await start({
      hosts: ['127.0.0.1', '::1'],
    })
    expect(server.port).toBeGreaterThan(0)
    expect(server.url).toBe(`postgres://postgres@localhost:${server.port}/postgres`)
    expect(server.shadowUrl).toBe(`postgres://postgres@localhost:${server.port}/prisma-shadow`)
    const client = await connect(server.url)
    expect((await client.query('SELECT 1 AS one')).rows).toEqual([
      { one: 1 },
    ])
    const status = await server.status()
    expect(status.connections).toEqual([
      expect.objectContaining({
        id: 1,
        database: 'main',
        transactionStatus: 'I',
        lastSql: 'SELECT 1 AS one',
      }),
    ])
    expect(status.lock).toEqual({
      owner: null,
      heldMs: 0,
      waiting: 0,
      waitingInternal: [],
    })
  })

  it('throws PORT_IN_USE when the first host cannot bind', async () => {
    const first = await start()
    const error = await createServer({
      dataDir: 'memory://',
      port: first.port,
      hosts: ['127.0.0.1'],
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SidegresError)
    expect(error).toMatchObject({ code: 'PORT_IN_USE' })
  })

  it('warns and keeps running when a later host cannot bind', async () => {
    const { logger, warnings } = recordingLogger()
    const server = await start({
      hosts: ['127.0.0.1', '192.0.2.1'],
      logger,
    })
    expect(server.hosts).toEqual(['127.0.0.1'])
    expect(warnings.some(line => line.includes('Not listening on 192.0.2.1'))).toBe(true)
  })

  it('has no shadow url when the shadow database is off', async () => {
    const server = await start({
      prisma: { shadowDatabase: false },
    })
    expect(server.shadowUrl).toBeNull()
  })

  it('rejects postgres as the shadow name before touching the data or home directory', async () => {
    const root = await dirs.create('shadow-name')
    const dir = join(root, 'home')
    const dataDir = join(root, 'data')
    const failure = await start({
      dir,
      dataDir,
      prisma: { shadowDatabase: 'postgres' },
    }).then(() => null, (error: unknown) => error)
    expect(failure).toMatchObject({
      code: 'CONFIG_INVALID',
      message: expect.stringContaining('main database'),
    })
    await expect(access(dir)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(access(dataDir)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each([false, 'custom-shadow'] as const)('rejects a stale prisma-shadow connection when the configured shadow is %s', async (shadowDatabase) => {
    const server = await start({
      mainDatabaseAliases: ['app', 'team db'],
      prisma: { shadowDatabase },
    })
    for (const name of ['prisma-shadow', 'App', 'typo']) {
      const unknown = new URL(server.url)
      unknown.pathname = `/${name}`
      await expect(connect(unknown.href)).rejects.toMatchObject({ code: '3D000', severity: 'FATAL' })
    }

    const main = await connect(server.url)
    await main.query('CREATE TABLE main_only (id int); INSERT INTO main_only VALUES (1)')
    for (const name of ['app', 'team db']) {
      const aliasUrl = new URL(server.url)
      aliasUrl.pathname = `/${encodeURIComponent(name)}`
      const alias = await connect(aliasUrl.href)
      expect((await alias.query('SELECT id FROM main_only')).rows).toEqual([
        { id: 1 },
      ])
    }
    if (server.shadowUrl) {
      const custom = await connect(server.shadowUrl)
      await expect(custom.query('SELECT * FROM main_only')).rejects.toThrow(/does not exist/)
    }
  })

  it.each([
    [
      ['postgres'],
      false,
    ],
    [
      ['prisma-shadow'],
      false,
    ],
    [
      ['duplicate', 'duplicate'],
      false,
    ],
    [
      ['custom-shadow'],
      'custom-shadow',
    ],
  ] as const)('rejects invalid main database aliases %j before touching the filesystem', async (mainDatabaseAliases, shadowDatabase) => {
    const root = await dirs.create('alias')
    const dir = join(root, 'home')
    const dataDir = join(root, 'data')
    await expect(start({
      dir,
      dataDir,
      mainDatabaseAliases,
      prisma: { shadowDatabase },
    })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: expect.stringContaining('mainDatabaseAliases'),
    })
    await expect(access(dir)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(access(dataDir)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('serves a fresh shadow database per connection', async () => {
    const server = await start()
    if (!server.shadowUrl)
      throw new Error('shadow url expected')
    const shadowA = await connect(server.shadowUrl)
    await shadowA.query('CREATE TABLE shadow_only (id int)')
    const shadowB = await connect(server.shadowUrl)
    await expect(shadowB.query('SELECT * FROM shadow_only')).rejects.toThrow(/does not exist/)
    const main = await connect(server.url)
    await expect(main.query('SELECT * FROM shadow_only')).rejects.toThrow(/does not exist/)
    expect((await server.status()).connections.map(info => info.database).sort()).toEqual(['main', 'shadow', 'shadow'])
  })

  it('keeps two servers in one process apart', async () => {
    const a = await start()
    const b = await start()
    const clientA = await connect(a.url)
    const clientB = await connect(b.url)
    await clientA.query('CREATE TABLE only_a (id int)')
    await clientA.query('BEGIN')
    expect((await clientB.query('SELECT 2 AS two')).rows).toEqual([
      { two: 2 },
    ])
    await expect(clientB.query('SELECT * FROM only_a')).rejects.toThrow(/does not exist/)
    expect((await b.status()).connections.map(info => info.id)).toEqual([1])
    await a.close()
    expect((await clientB.query('SELECT 3 AS three')).rows).toEqual([
      { three: 3 },
    ])
  })
})

describe('seed option', () => {
  const FIXTURE = join(import.meta.dirname, '../fixtures/seed/basic')

  async function seedProject() {
    const configDir = await dirs.create('seed-project')
    await cp(FIXTURE, join(configDir, 'testdata'), { recursive: true })
    return configDir
  }

  async function rejection(promise: Promise<unknown>) {
    const error = await promise.then(() => null, (caught: unknown) => caught)
    expect(error).toBeInstanceOf(SidegresError)
    return error instanceof SidegresError
      ? error
      : new SidegresError('INTERNAL', 'not a SidegresError')
  }

  it('seeds through server.seed and the control socket', { timeout: 90_000 }, async () => {
    const configDir = await seedProject()
    const phases: string[] = []
    const server = await start({
      seed: localDir('./testdata', {
        params: { 'demo.target_date': '2026-06-03' },
      }),
      configDir,
      seedAuto: false,
      onSeedProgress: event => phases.push(event.phase),
    })
    expect(server.seedStartup).toEqual({ action: 'none' })
    expect(await server.seed.status()).toMatchObject({ configured: true, label: 'local:./testdata', seeded: null })
    const result = await server.seed.run()
    expect(result).toMatchObject({ operation: 'seed', tableCount: 2, rowCount: 4 })
    expect(phases).toContain('apply')

    const client = await connect(server.url)
    expect((await client.query(`SELECT value FROM demo.meta WHERE key = 'anchor_date'`)).rows).toEqual([
      { value: '2026-06-01' },
    ])
    await client.end()

    const socket = controlSocketPath(server.homeDir)
    const present = await rejection(callControl(socket, 'seed.run', { confirmed: false }))
    expect(present.code).toBe('SEED_DATA_PRESENT')
    const events: string[] = []
    const refreshed = await callControl(socket, 'seed.refresh', {
      params: { 'demo.target_date': '2026-06-10' },
    }, {
      onProgress: event => events.push(event.phase),
    })
    expect(refreshed).toMatchObject({ operation: 'seed.refresh' })
    expect(events).toContain('refresh')
    expect(await callControl(socket, 'seed.verify', {})).toEqual({ total: 2, failed: [] })
    expect(await callControl(socket, 'seed.status', {})).toMatchObject({
      configured: true,
      seeded: {
        overrides: { 'demo.target_date': '2026-06-10' },
      },
    })
    expect((await rejection(callControl(socket, 'seed.run', { confirmed: 'yes' }))).code).toBe('CONTROL_INVALID')
  })

  it('seeds before listening and resolves after the startup seed', { timeout: 90_000 }, async () => {
    const configDir = await seedProject()
    const phases: string[] = []
    const server = await start({
      seed: localDir('./testdata', {
        params: { 'demo.target_date': '2026-06-03' },
      }),
      configDir,
      onSeedProgress: event => phases.push(event.phase),
    })
    expect(server.seedStartup).toMatchObject({
      action: 'seeded',
      result: { operation: 'seed', tableCount: 2, rowCount: 4 },
    })
    expect(phases).toContain('apply')
    const client = await connect(server.url)
    expect((await client.query(`SELECT value FROM demo.meta WHERE key = 'anchor_date'`)).rows).toEqual([
      { value: '2026-06-01' },
    ])
  })

  it('memory mode seeds on every start and saves no snapshots', { timeout: 90_000 }, async () => {
    const configDir = await seedProject()
    for (let round = 0; round < 2; round++) {
      const server = await start({
        seed: localDir('./testdata'),
        configDir,
      })
      expect(server.seedStartup).toMatchObject({
        action: 'seeded',
        result: { preSeedSnapshot: false, seedSnapshot: false },
      })
      expect((await server.status()).snapshots).toEqual([])
      expect((await server.seed.status()).project.snapshots).toEqual([])
      await server.close()
    }
  })

  it('reports a failed startup seed and still listens', { timeout: 90_000 }, async () => {
    const server = await start({
      seed: defineSeed({
        label: 'acme/app-testdata',
        resolve: async () => {
          throw new SidegresError('SEED_SOURCE_UNAVAILABLE', 'acme/app-testdata is not reachable')
        },
        apply: async () => {},
      }),
    })
    expect(server.seedStartup).toEqual({
      action: 'failed',
      error: { code: 'SEED_SOURCE_UNAVAILABLE', message: 'acme/app-testdata is not reachable' },
      during: 'seed',
    })
    const client = await connect(server.url)
    expect((await client.query('SELECT 1 AS one')).rows).toEqual([
      { one: 1 },
    ])
  })

  it('fails with PORT_IN_USE before any seed work', async () => {
    const blocker = net.createServer()
    await new Promise<void>(resolve => blocker.listen(0, '127.0.0.1', () => resolve()))
    const address = blocker.address()
    const port = typeof address === 'object' && address !== null
      ? address.port
      : 0
    let resolved = 0
    try {
      const error = await rejection(createServer({
        dataDir: 'memory://',
        port,
        hosts: ['127.0.0.1'],
        seed: defineSeed({
          label: 'acme/app-testdata',
          resolve: async () => {
            resolved++
            return { dir: '.', version: 'v1' }
          },
          apply: async () => {},
        }),
      }))
      expect(error.code).toBe('PORT_IN_USE')
      expect(resolved).toBe(0)
    }
    finally {
      await new Promise<void>(resolve => blocker.close(() => resolve()))
    }
  })

  it('aborts the startup seed, cleans up and releases the home', { timeout: 90_000 }, async () => {
    const dir = await dirs.create('seed-abort')
    const controller = new AbortController()
    const error = await rejection(createServer({
      dir,
      port: 0,
      hosts: ['127.0.0.1'],
      signal: controller.signal,
      seed: defineSeed({
        label: 'acme/app-testdata',
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async (ctx) => {
          await ctx.db.exec('CREATE TABLE demo_items (id int)')
          controller.abort()
          await ctx.db.exec('INSERT INTO demo_items VALUES (1)')
        },
      }),
    }))
    expect(error.code).toBe('ABORTED')
    const server = await start({
      dir,
      dataDir: undefined,
      seedAuto: false,
      seed: localDir('./testdata'),
    })
    await expect(access(swapPaths(server.dataDir).work)).rejects.toThrow()
    const client = await connect(server.url)
    expect((await client.query(`SELECT count(*)::int AS tables FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema')`)).rows).toEqual([
      { tables: 0 },
    ])
  })

  it('rejects with ABORTED when the startup refresh is aborted', { timeout: 90_000 }, async () => {
    const dir = await dirs.create('refresh-abort')
    const controller = new AbortController()
    const seed = (refresh: () => Promise<void>) => defineSeed({
      label: 'acme/app-testdata',
      resolve: async () => ({ dir: '.', version: 'v1' }),
      apply: async (ctx) => {
        await ctx.db.exec('CREATE TABLE demo_items (id int)')
      },
      isStale: async () => true,
      refresh,
    })
    const first = await start({
      dir,
      dataDir: undefined,
      seed: seed(async () => {}),
    })
    servers.splice(servers.indexOf(first), 1)
    await first.close()
    const error = await rejection(createServer({
      dir,
      port: 0,
      hosts: ['127.0.0.1'],
      signal: controller.signal,
      seed: seed(async () => {
        controller.abort()
        controller.signal.throwIfAborted()
      }),
    }))
    expect(error.code).toBe('ABORTED')
  })

  it('answers SEED_NOT_CONFIGURED without a seed; prune still works', async () => {
    const server = await start()
    expect(server.seedStartup).toBeNull()
    expect((await rejection(server.seed.status())).code).toBe('SEED_NOT_CONFIGURED')
    const socket = controlSocketPath(server.homeDir)
    const error = await rejection(callControl(socket, 'seed.run', { confirmed: true }))
    expect(error).toMatchObject({
      code: 'SEED_NOT_CONFIGURED',
      message: expect.stringContaining('restart'),
    })
    expect(await callControl(socket, 'seed.prune', {})).toEqual({ removedBytes: 0, removedEntries: 0 })
  })

  it('rejects seed with an injected pglite engine and values that are no seed definition', async () => {
    const dir = await dirs.create('seed-usage')
    const injected = await rejection(createServer({
      dir,
      port: 0,
      seed: localDir('./testdata'),
      pglite: async () => {
        throw new Error('not reached')
      },
    }))
    expect(injected.code).toBe('USAGE')
    const invalid: Parameters<typeof createServer>[0] = JSON.parse('{"dataDir":"memory://","port":0,"seed":{"label":"fake"}}')
    const error = await rejection(createServer(invalid))
    expect(error.code).toBe('CONFIG_INVALID')
    expect(error.message).toContain('seed: expected a seed definition')
  })
})

describe('wire behaviour', () => {
  it.each<Record<string, string>>([
    { user: 'postgres' },
    { user: 'postgres', database: '' },
  ])('accepts a default database startup packet %j', async (params) => {
    const server = await start()
    const { data } = await rawExchange(server.port, startupPacket(params), 1)
    expect(data.toString('ascii', 0, 1)).toBe('R')
  })

  it('sends a single fatal error instead of authenticating an unknown database', async () => {
    const server = await start()
    const { data, closed } = await rawExchange(server.port, startupPacket({ user: 'postgres', database: 'unknown' }), Number.POSITIVE_INFINITY)
    expect(closed).toBe(true)
    expect(data.toString('ascii', 0, 1)).toBe('E')
    expect(data.length).toBe(data.readInt32BE(1) + 1)
    expect(data.toString('utf8', 5).split('\0')).toEqual(expect.arrayContaining(['SFATAL', 'C3D000']))
  })

  it('answers N to an SSLRequest', async () => {
    const server = await start()
    const { data } = await rawExchange(server.port, Buffer.concat([
      int32(8),
      int32(SSL_REQUEST_CODE),
    ]), 1)
    expect(data.toString()).toBe('N')
  })

  it('closes the socket on a CancelRequest', async () => {
    const server = await start()
    const { closed, data } = await rawExchange(server.port, Buffer.concat([
      int32(16),
      int32(CANCEL_REQUEST_CODE),
      int32(1),
      int32(0),
    ]), 1)
    expect(closed).toBe(true)
    expect(data.length).toBe(0)
  })

  it('rejects COPY FROM STDIN with the documented text and stays usable', async () => {
    const server = await start()
    const client = await connect(server.url)
    await client.query('CREATE TABLE t (id int)')
    await expect(client.query('COPY t FROM STDIN')).rejects.toThrow('COPY FROM STDIN is not supported over the wire. Use `pg_dump --inserts`, or `sidegres import`.')
    expect((await client.query('SELECT count(*)::int AS n FROM t')).rows).toEqual([
      { n: 0 },
    ])
  })

  it('deallocates only the statements of the calling connection', async () => {
    const server = await start()
    const a = await connect(server.url)
    const b = await connect(server.url)
    await a.query({ name: 's0', text: 'SELECT 1 AS v' })
    await b.query({ name: 's0', text: 'SELECT 2 AS v' })
    await b.query('DEALLOCATE ALL')
    expect((await a.query({ name: 's0', text: 'SELECT 1 AS v' })).rows).toEqual([
      { v: 1 },
    ])
    const { rows } = await a.query<{ name: string }>('SELECT name FROM pg_prepared_statements ORDER BY name')
    expect(rows.map(row => row.name)).toEqual(['c1_s0'])
  })

  it('rolls back an open transaction and resets the session on disconnect', async () => {
    const server = await start({
      prisma: { borrowAfterMs: 0 },
    })
    const a = await connect(server.url)
    await a.query('CREATE TABLE t (id int)')
    await a.query('BEGIN')
    await a.query('INSERT INTO t VALUES (1)')
    await a.query(`SET search_path TO ''`)
    await a.end()
    const b = await connect(server.url)
    expect((await b.query('SELECT count(*)::int AS n FROM t')).rows).toEqual([
      { n: 0 },
    ])
  })

  it('closes every connection with FATAL 57P01 through the registry on close', async () => {
    const server = await start()
    const client = await connect(server.url)
    const ended = new Promise<Error | undefined>((resolve) => {
      client.once('error', error => resolve(error))
      client.once('end', () => resolve(undefined))
    })
    await client.query('BEGIN')
    await server.close()
    const error = await ended
    expect(error).toMatchObject({ code: '57P01' })
  })

  it('closes a connection whose peer stops reading', async () => {
    const server = await start()
    const socket = net.connect(server.port, '127.0.0.1')
    socket.on('error', () => {})
    await new Promise<void>(resolve => socket.once('connect', () => resolve()))
    const ready = new Promise<void>(resolve => socket.once('data', () => resolve()))
    socket.write(startupPacket({ user: 'postgres', database: 'postgres' }))
    await ready
    socket.pause()
    socket.write(simpleQuery(`SELECT repeat('x', 1024 * 1024) FROM generate_series(1, 64)`))
    await vi.waitFor(async () => {
      expect((await server.status()).connections[0]?.lastSql).toContain('generate_series')
    })
    await vi.waitFor(async () => {
      expect((await server.status()).lock.owner).toBeNull()
    })
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
    await server.close()
    socket.resume()
    await closed
  })

  it('still delivers the FATAL error to a slow reader with a large pending response', async () => {
    const server = await start()
    const socket = net.connect(server.port, '127.0.0.1')
    socket.on('error', () => {})
    await new Promise<void>(resolve => socket.once('connect', () => resolve()))
    const ready = new Promise<void>(resolve => socket.once('data', () => resolve()))
    socket.write(startupPacket({ user: 'postgres', database: 'postgres' }))
    await ready
    socket.pause()
    socket.write(simpleQuery(`SELECT repeat('x', 1024 * 1024) FROM generate_series(1, ${SLOW_READER_MB})`))
    await vi.waitFor(async () => {
      expect((await server.status()).lock.owner).toBeNull()
      expect((await server.status()).connections[0]?.lastSql).toContain('generate_series')
    })
    const chunks: Buffer[] = []
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
    const closing = server.close()
    await vi.waitFor(async () => {
      expect((await server.status()).connections).toEqual([])
    })
    socket.on('data', chunk => chunks.push(chunk))
    socket.resume()
    await closed
    await closing
    expect(Buffer.concat(chunks).includes('SFATAL\0C57P01\0')).toBe(true)
  })
})
