import { mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { join } from 'pathe'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { withServerOrOffline } from '../../src/cli/runner.ts'
import { createPGlite } from '../../src/database/index.ts'
import { beginSwap, findByPort, LEGACY_LOCK_FILE, readServerInfo } from '../../src/home/index.ts'
import { createServer } from '../../src/index.ts'
import { silentLogger } from '../../src/logger.ts'
import { openOffline } from '../../src/offline.ts'
import { deadPid, tempDirs } from './home/helpers.ts'

const dirs = tempDirs('createServer')

afterAll(dirs.cleanup)

const base = {
  port: 0,
  hosts: ['127.0.0.1'],
}

async function exists(path: string) {
  return stat(path).then(() => true, () => false)
}

async function rejection(promise: Promise<unknown>) {
  return promise.then(() => {
    throw new Error('expected a rejection')
  }, (error: unknown) => error)
}

describe('createServer: home directory', () => {
  it('holds server.json with the actual port and writes the health file; close removes both', async () => {
    const root = await dirs.create('lock')
    const dir = join(root, 'home')
    const healthFile = join(root, 'health', 'ok')
    const server = await createServer({ ...base, dir, healthFile })
    try {
      expect(server.homeDir).toBe(dir)
      expect(server.dataDir).toBe(join(dir, 'data'))
      expect(server.pgVersion).toMatch(/^18\./)
      expect(server.pgliteVersion).toBe('0.5.17')
      expect(await readServerInfo(dir)).toMatchObject({
        pid: process.pid,
        mode: 'server',
        port: server.port,
        hosts: ['127.0.0.1'],
        pgMajor: '18',
      })
      expect(await readFile(healthFile, 'utf8')).toBe('')
    }
    finally {
      await server.close()
    }
    expect(await readServerInfo(dir)).toBeNull()
    expect(await exists(healthFile)).toBe(false)
    expect(await readFile(join(dir, 'data', 'PG_VERSION'), 'utf8')).toMatch(/^18/)
  })

  it('refuses to overwrite an existing health file and releases startup ownership', async () => {
    const root = await dirs.create('health-existing')
    const dir = join(root, 'home')
    const healthFile = join(root, 'ready')
    await writeFile(healthFile, 'keep this file')
    await expect(createServer({ ...base, dir, healthFile })).rejects.toMatchObject({ code: 'FILE_EXISTS' })
    expect(await readFile(healthFile, 'utf8')).toBe('keep this file')
    expect(await readServerInfo(dir)).toBeNull()
  })

  it.skipIf(process.platform === 'win32')('refuses a symbolic link as a health file', async () => {
    const root = await dirs.create('health-link')
    const target = join(root, 'keep')
    const healthFile = join(root, 'ready')
    await writeFile(target, 'keep this file')
    await symlink(target, healthFile)
    await expect(createServer({
      ...base,
      dir: join(root, 'home'),
      healthFile,
    })).rejects.toMatchObject({ code: 'FILE_EXISTS' })
    expect(await readFile(target, 'utf8')).toBe('keep this file')
    expect(await readlink(healthFile)).toBe(target)
  })

  it('preserves a replacement health file on shutdown', async () => {
    const root = await dirs.create('health-replaced')
    const healthFile = join(root, 'ready')
    const replacement = join(root, 'other')
    const server = await createServer({
      ...base,
      dir: join(root, 'home'),
      healthFile,
    })
    try {
      await writeFile(replacement, '')
      await rename(replacement, healthFile)
    }
    finally {
      await server.close()
    }
    expect(await readFile(healthFile, 'utf8')).toBe('')
  })

  it('reports a corrupt capture.json in status and warns once per distinct problem', async () => {
    const dir = join(await dirs.create('capture'), 'home')
    const warn = vi.fn()
    const server = await createServer({
      ...base,
      dir,
      logger: { ...silentLogger, warn },
    })
    try {
      await writeFile(join(dir, 'capture.json'), 'not json')
      expect(await server.status()).toMatchObject({
        capture: null,
        captureProblem: expect.stringContaining('not valid JSON'),
      })
      await server.status()
      await writeFile(join(dir, 'capture.json'), '{}')
      expect((await server.status()).captureProblem).toContain('not a capture state')
      await server.status()
      const captureWarnings = () => warn.mock.calls.filter(([message]) => String(message).startsWith('ignoring the capture'))
      expect(captureWarnings()).toHaveLength(2)
      await writeFile(join(dir, 'capture.json'), JSON.stringify({ baseline: '@capture', startedAt: '2026-11-27T10:00:00.000Z' }))
      expect(await server.status()).toMatchObject({
        capture: { baseline: '@capture' },
      })
      expect((await server.status()).captureProblem).toBeUndefined()
      await writeFile(join(dir, 'capture.json'), 'not json')
      await server.status()
      expect(captureWarnings()).toHaveLength(3)
    }
    finally {
      await server.close()
    }
  })

  it('throws HOME_IN_USE for a second server on the same dir in one process', async () => {
    const dir = join(await dirs.create('twice'), 'home')
    const server = await createServer({ ...base, dir })
    try {
      expect(await rejection(createServer({ ...base, dir }))).toMatchObject({
        code: 'HOME_IN_USE',
        details: { pid: process.pid, mode: 'server' },
      })
    }
    finally {
      await server.close()
    }
  })

  it('reports failed shutdown and keeps the data locked when closing the engine fails', async () => {
    const dir = await dirs.create('close-failed')
    const dataDir = join(dir, 'pg')
    const { pglite } = await createPGlite({ dataDir })
    vi.spyOn(pglite, 'close').mockRejectedValueOnce(new Error('engine close failed'))
    try {
      const server = await createServer({
        ...base,
        dataDir,
        pglite: async () => pglite,
      })
      await withServerOrOffline({
        homeDir: server.homeDir,
        offline: { dir: server.homeDir },
      }, {
        async online(online) {
          await expect(online.isClosed()).resolves.toBe(false)
          await expect(server.close()).rejects.toThrow('engine close failed')
          await expect(online.isClosed()).rejects.toMatchObject({ code: 'STOP_FAILED' })
        },
      })
      expect(pglite.closed).toBe(false)
      await expect(createServer({
        ...base,
        dataDir,
        dir: join(dir, 'other'),
      })).rejects.toMatchObject({ code: 'HOME_IN_USE' })
    }
    finally {
      await pglite.close()
    }
  })

  it.each([false, true])('closes a failed injected setup before releasing its lease (close fails %s)', async (closeFails) => {
    const root = await dirs.create('setup-failed')
    const dataDir = join(root, 'pg')
    const { pglite } = await createPGlite({ dataDir })
    vi.spyOn(pglite, 'query').mockRejectedValueOnce(new Error('engine setup failed'))
    const close = vi.spyOn(pglite, 'close')
    if (closeFails) {
      close.mockRejectedValueOnce(new Error('engine close failed'))
    }
    try {
      await expect(createServer({
        ...base,
        dataDir,
        pglite: async () => pglite,
      })).rejects.toMatchObject({ code: 'PGLITE_START_FAILED' })
      expect(close).toHaveBeenCalledOnce()
      expect(pglite.closed).toBe(!closeFails)
      const opening = openOffline({
        dataDir,
        dir: join(root, 'offline'),
      })
      if (closeFails) {
        await expect(opening).rejects.toMatchObject({ code: 'HOME_IN_USE' })
      }
      else {
        await (await opening).close()
        expect(await exists(`${dataDir}.sidegres.lock`)).toBe(false)
      }
    }
    finally {
      if (!pglite.closed) {
        await pglite.close()
      }
    }
  })

  it('puts the home next to an explicit data directory', async () => {
    const root = await dirs.create('sibling')
    const dataDir = join(root, 'pg')
    const server = await createServer({ ...base, dataDir })
    try {
      expect(server.homeDir).toBe(`${dataDir}.sidegres`)
      expect(await readServerInfo(`${dataDir}.sidegres`)).not.toBeNull()
    }
    finally {
      await server.close()
    }
  })

  it('refuses another Postgres major and releases the home', async () => {
    const root = await dirs.create('major')
    const dataDir = join(root, 'pg')
    await mkdir(dataDir, { recursive: true })
    await writeFile(join(dataDir, 'PG_VERSION'), '16\n')
    const error = await rejection(createServer({ ...base, dataDir }))
    expect(error).toMatchObject({ code: 'PG_MAJOR_MISMATCH' })
    expect(await readServerInfo(`${dataDir}.sidegres`)).toBeNull()
  })

  it('releases everything when listening fails', async () => {
    const first = await createServer({ ...base, dataDir: 'memory://' })
    const dir = join(await dirs.create('port'), 'home')
    try {
      const error = await rejection(createServer({ ...base, port: first.port, dir }))
      expect(error).toMatchObject({ code: 'PORT_IN_USE' })
      expect(await readdir(dir)).toEqual(['data'])
    }
    finally {
      await first.close()
    }
  })

  it('recovers an interrupted swap and removes a stale legacy lock', async () => {
    const root = await dirs.create('recover')
    const dir = join(root, 'home')
    await mkdir(dir)
    const { previous, next } = await beginSwap(join(dir, 'data'))
    const { pglite } = await createPGlite({ dataDir: previous })
    await pglite.close()
    await writeFile(join(previous, LEGACY_LOCK_FILE), String(await deadPid()))
    await mkdir(next)
    const server = await createServer({ ...base, dir })
    try {
      expect((await readdir(dir)).sort()).toEqual(['data', 'data.sidegres.lock', 'server.json'])
      expect(await exists(join(dir, 'data', LEGACY_LOCK_FILE))).toBe(false)
    }
    finally {
      await server.close()
    }
  })

  it('takes over server.json of a dead process', async () => {
    const dir = join(await dirs.create('stale'), 'home')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'server.json'), JSON.stringify({
      pid: await deadPid(),
      mode: 'server',
      port: 1,
      hosts: [],
      controlSocket: null,
      startedAt: new Date().toISOString(),
      toolVersion: '0.0.0',
      pgMajor: '18',
    }))
    const server = await createServer({ ...base, dir })
    expect((await readServerInfo(dir))?.pid).toBe(process.pid)
    await server.close()
  })

  it('rejects invalid options with CONFIG_INVALID', async () => {
    const error = await rejection(createServer({
      port: 70_000,
      prisma: { borrowAfterMs: -1 },
    }))
    expect(error).toMatchObject({ code: 'CONFIG_INVALID' })
    expect(String(error instanceof Error && error.message)).toMatch(/port[\s\S]*prisma\.borrowAfterMs/)
  })
})

describe('createServer: memory mode', () => {
  it('creates a temp home and a per-port registry entry; close removes both', async () => {
    const server = await createServer({ ...base, dataDir: 'memory://' })
    const homeDir = server.homeDir
    try {
      expect(homeDir.startsWith(join(tmpdir(), 'sidegres-'))).toBe(true)
      expect(await readServerInfo(homeDir)).toMatchObject({ port: server.port })
      expect(await findByPort(server.port)).toMatchObject({ pid: process.pid, port: server.port })
    }
    finally {
      await server.close()
    }
    expect(await exists(homeDir)).toBe(false)
    expect(await findByPort(server.port)).toBeNull()
  })

  it('unregisters its port before reuse while the old engine is still closing', async () => {
    const { pglite } = await createPGlite()
    const closeEngine = pglite.close.bind(pglite)
    const engineClosing = Promise.withResolvers<void>()
    const releaseEngine = Promise.withResolvers<void>()
    vi.spyOn(pglite, 'close').mockImplementationOnce(async () => {
      engineClosing.resolve()
      await releaseEngine.promise
      await closeEngine()
    })
    const first = await createServer({
      ...base,
      dataDir: 'memory://',
      pglite: async () => pglite,
    })
    const firstClosed = first.close()
    let next: Awaited<ReturnType<typeof createServer>> | undefined
    try {
      await engineClosing.promise
      expect(await findByPort(first.port)).toBeNull()
      next = await createServer({ ...base, dataDir: 'memory://', port: first.port })
      releaseEngine.resolve()
      await firstClosed
      expect(await findByPort(next.port)).toEqual(await readServerInfo(next.homeDir))
    }
    finally {
      releaseEngine.resolve()
      await firstClosed
      await next?.close()
    }
  })

  it.each([false, true])('preserves an explicit home under the temp directory (startup fails: %s)', async (startupFails) => {
    const dir = await mkdtemp(join(tmpdir(), 'sidegres-explicit-'))
    const sentinel = join(dir, 'keep.txt')
    try {
      await writeFile(sentinel, 'keep')
      const options = { ...base, dataDir: 'memory://', dir }
      if (startupFails) {
        await expect(createServer({
          ...options,
          pglite: async () => { throw new Error('engine startup failed') },
        })).rejects.toThrow('engine startup failed')
      }
      else {
        const server = await createServer(options)
        await server.close()
      }
      expect(await readFile(sentinel, 'utf8')).toBe('keep')
      expect(await readServerInfo(dir)).toBeNull()
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
