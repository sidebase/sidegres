import type { Buffer } from 'node:buffer'
import type { ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import type { HomeLock } from '../../../src/home/index.ts'
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { link, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { SidegresError } from '../../../src/errors.ts'
import { acquireHome, errorCode, findLiveServer, readServerInfo, releaseHome } from '../../../src/home/index.ts'
import { deadPid, serverInfo, tempDirs } from './helpers.ts'

const CHILD = fileURLToPath(new URL('../../helpers/homeChild.ts', import.meta.url))

const dirs = tempDirs('serverInfo')
const tempDir = dirs.create

vi.mock(import('node:fs/promises'), async (original) => {
  const fs = await original()
  return {
    ...fs,
    link: vi.fn(fs.link),
    unlink: vi.fn(fs.unlink),
    writeFile: vi.fn(fs.writeFile),
  }
})

afterAll(dirs.cleanup)

async function rejection(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (caught: unknown) => caught)
  if (!(error instanceof SidegresError)) {
    throw new Error(`expected SidegresError, got ${String(error)}`)
  }
  return error
}

type Child = ChildProcessByStdio<Writable, Readable, null>

function nextLine(child: Child) {
  return new Promise<string>((resolve, reject) => {
    let buffer = ''
    function onData(chunk: Buffer) {
      buffer += chunk.toString()
      const index = buffer.indexOf('\n')
      if (index !== -1) {
        child.stdout.off('data', onData)
        resolve(buffer.slice(0, index))
      }
    }
    child.stdout.on('data', onData)
    child.once('exit', code => reject(new Error(`child exited with ${code}`)))
  })
}

describe('home: server.json lock', () => {
  it('creates server.json and the home directory', async () => {
    const homeDir = join(await tempDir('acquire'), 'nested', '.sidegres')
    const info = serverInfo()
    const lock = await acquireHome(homeDir, info)
    expect(await readServerInfo(homeDir)).toEqual(info)
    expect(await findLiveServer(homeDir)).toEqual(info)
    await lock.release()
    expect(await readServerInfo(homeDir)).toBeNull()
  })

  it('leaves no temp files behind', async () => {
    const homeDir = await tempDir('clean')
    const lock = await acquireHome(homeDir, serverInfo())
    await lock.update({
      port: 5432,
      hosts: ['127.0.0.1'],
    })
    expect(await readdir(homeDir)).toEqual(['server.json'])
    await lock.release()
  })

  it('refuses a home held by a live pid, also its own', async () => {
    const homeDir = await tempDir('in-use')
    const lock = await acquireHome(homeDir, serverInfo())
    const error = await rejection(acquireHome(homeDir, serverInfo({ mode: 'offline' })))
    expect(error.code).toBe('HOME_IN_USE')
    expect(error.message).toContain(String(process.pid))
    expect(error.message).toContain('server')
    expect(error.details).toMatchObject({ pid: process.pid, mode: 'server' })
    await lock.release()
  })

  it('counts EPERM-style liveness from the injected check', async () => {
    const homeDir = await tempDir('eperm')
    await writeFile(join(homeDir, 'server.json'), JSON.stringify(serverInfo({ pid: 1 })))
    const error = await rejection(acquireHome(homeDir, serverInfo(), {
      isAlive: () => true,
    }))
    expect(error.code).toBe('HOME_IN_USE')
  })

  it('replaces a stale file of a dead pid', async () => {
    const homeDir = await tempDir('stale')
    await writeFile(join(homeDir, 'server.json'), JSON.stringify(serverInfo({ pid: await deadPid() })))
    expect(await findLiveServer(homeDir)).toBeNull()
    const info = serverInfo()
    const lock = await acquireHome(homeDir, info)
    expect(await readServerInfo(homeDir)).toEqual(info)
    await lock.release()
  })

  it('replaces a corrupt file', async () => {
    const homeDir = await tempDir('corrupt')
    await writeFile(join(homeDir, 'server.json'), '{"pid":')
    const lock = await acquireHome(homeDir, serverInfo())
    expect(await readServerInfo(homeDir)).not.toBeNull()
    await lock.release()
  })

  it('excludes a second claimant while a fallback lock is being written', async () => {
    const homeDir = await tempDir('fallback-race')
    const file = join(homeDir, 'server.json')
    const guard = `${file}.takeover`
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const resume = Promise.withResolvers<void>()
    let opened = false
    let contention: 'blocked' | 'unlinked' | undefined
    vi.mocked(link).mockRejectedValue(Object.assign(new Error('hardlinks unavailable'), { code: 'EPERM' }))
    vi.mocked(unlink).mockImplementation(async (path) => {
      await fs.unlink(path)
      if (path === file) {
        contention ??= 'unlinked'
      }
    })
    vi.mocked(writeFile).mockImplementation(async (path, data, options) => {
      if (path === file && !opened) {
        const handle = await fs.open(file, 'wx')
        opened = true
        try {
          await resume.promise
          await handle.writeFile(data)
        }
        finally {
          await handle.close()
        }
        return
      }
      await fs.writeFile(path, data, options).catch((error: unknown) => {
        if (path === guard && errorCode(error) === 'EEXIST') {
          contention ??= 'blocked'
        }
        throw error
      })
    })
    const first = acquireHome(homeDir, serverInfo())
    void first.catch(() => {})
    let second: Promise<HomeLock> | undefined
    try {
      await vi.waitFor(() => expect(opened).toBe(true))
      second = acquireHome(homeDir, serverInfo({ mode: 'offline' }))
      void second.catch(() => {})
      await vi.waitFor(() => expect(contention).toBeDefined())
      resume.resolve()
      expect(contention).toBe('blocked')
      await expect(first).resolves.toBeDefined()
      await expect(second).rejects.toMatchObject({ code: 'HOME_IN_USE' })
      expect(await readServerInfo(homeDir)).toMatchObject({ mode: 'server' })
      expect(await readdir(homeDir)).toEqual(['server.json'])
    }
    finally {
      resume.resolve()
      const attempts = second === undefined
        ? [first]
        : [first, second]
      for (const result of await Promise.allSettled(attempts)) {
        if (result.status === 'fulfilled') {
          await result.value.release()
        }
      }
      vi.mocked(link).mockImplementation(fs.link)
      vi.mocked(unlink).mockImplementation(fs.unlink)
      vi.mocked(writeFile).mockImplementation(fs.writeFile)
    }
  })

  it('update rewrites the record but keeps the pid', async () => {
    const homeDir = await tempDir('update')
    const lock = await acquireHome(homeDir, serverInfo())
    await lock.update({
      port: 6543,
      hosts: ['::1'],
      controlSocket: '/tmp/x.sock',
    })
    expect(await readServerInfo(homeDir)).toMatchObject({
      pid: process.pid,
      port: 6543,
      hosts: ['::1'],
      controlSocket: '/tmp/x.sock',
    })
    expect(lock.info.port).toBe(6543)
    await lock.release()
  })

  it('release removes the file only if it still belongs to this process', async () => {
    const homeDir = await tempDir('release')
    const lock = await acquireHome(homeDir, serverInfo())
    const other = serverInfo({ pid: process.pid + 100_000 })
    await writeFile(join(homeDir, 'server.json'), JSON.stringify(other))
    await lock.release()
    expect(await readServerInfo(homeDir)).toEqual(other)

    await releaseHome(homeDir, { pid: process.pid, startedAt: other.startedAt })
    expect(await stat(join(homeDir, 'server.json'))).toBeTruthy()
  })

  async function race(homeDir: string, count: number) {
    const children: Child[] = Array.from({ length: count }, () => spawn(process.execPath, [CHILD, homeDir], {
      stdio: ['pipe', 'pipe', 'inherit'],
    }))
    try {
      expect(await Promise.all(children.map(nextLine))).toEqual(children.map(() => 'ready'))
      const results = children.map(nextLine)
      for (const child of children) {
        child.stdin.write('go\n')
      }
      const outcomes = await Promise.all(results)
      expect(outcomes.filter(outcome => outcome === 'acquired')).toHaveLength(1)
      expect(outcomes.filter(outcome => outcome !== 'acquired')).toEqual(Array.from({ length: count - 1 }).fill('HOME_IN_USE'))
      const winner = await readServerInfo(homeDir)
      expect(children[outcomes.indexOf('acquired')]?.pid).toBe(winner?.pid)
    }
    finally {
      await Promise.all(children.map(child => new Promise((resolve) => {
        if (child.exitCode !== null) {
          resolve(null)
          return
        }
        child.once('exit', resolve)
        child.stdin.end()
      })))
    }
    expect(await readServerInfo(homeDir)).toBeNull()
    expect(await readdir(homeDir)).toEqual([])
  }

  it('lets exactly one of two processes starting at the same moment win', async () => {
    const homeDir = await tempDir('race')
    for (let round = 0; round < 5; round++) {
      await race(homeDir, 2)
    }
  })

  it('lets exactly one of three processes win over a stale server.json', async () => {
    const homeDir = await tempDir('race-stale')
    const stale = serverInfo({ pid: await deadPid() })
    for (let round = 0; round < 8; round++) {
      await writeFile(join(homeDir, 'server.json'), JSON.stringify(stale))
      await race(homeDir, 3)
    }
  })

  it('lets exactly one of many concurrent contenders win over a stale record', async () => {
    const homeDir = await tempDir('stress')
    const livePids = new Set<number>()
    const isAlive = (pid: number) => livePids.has(pid)
    for (let round = 0; round < 20; round++) {
      await writeFile(join(homeDir, 'server.json'), JSON.stringify(serverInfo({ pid: 800_000 + round })))
      const pids = Array.from({ length: 8 }, (_, index) => 900_000 + round * 100 + index)
      for (const pid of pids) {
        livePids.add(pid)
      }
      const outcomes = await Promise.allSettled(pids.map(pid => acquireHome(homeDir, serverInfo({ pid }), { isAlive })))
      const winners = outcomes.filter(outcome => outcome.status === 'fulfilled')
      expect(winners).toHaveLength(1)
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') {
          expect(outcome.reason).toMatchObject({ code: 'HOME_IN_USE' })
        }
      }
      const holder = await readServerInfo(homeDir)
      expect(winners[0]?.status === 'fulfilled' && winners[0].value.info.pid).toBe(holder?.pid)
      for (const pid of pids) {
        livePids.delete(pid)
      }
      expect((await readdir(homeDir)).sort()).toEqual(['server.json'])
    }
  })

  it('never deletes a live lock that replaced the stale record during takeover', async () => {
    const homeDir = await tempDir('swap-in')
    const file = join(homeDir, 'server.json')
    const stalePid = await deadPid()
    const live = serverInfo({ pid: 777_777 })
    await writeFile(file, JSON.stringify(serverInfo({ pid: stalePid })))
    let swapped = false
    function isAlive(pid: number) {
      if (pid === stalePid && !swapped) {
        // Another contender finished its takeover right after this one judged the record stale.
        swapped = true
        writeFileSync(file, JSON.stringify(live))
        return false
      }
      return pid === live.pid
    }
    const error = await rejection(acquireHome(homeDir, serverInfo({ pid: 888_888 }), { isAlive }))
    expect(error.details).toMatchObject({ pid: live.pid })
    expect(await readServerInfo(homeDir)).toEqual(live)
    expect((await readdir(homeDir)).sort()).toEqual(['server.json'])
  })

  it('takes over a record of its own pid that predates this process', async () => {
    const homeDir = await tempDir('own-pid-old')
    const old = serverInfo({
      startedAt: new Date(Date.now() - process.uptime() * 1000 - 60_000).toISOString(),
    })
    await writeFile(join(homeDir, 'server.json'), JSON.stringify(old))
    expect(await findLiveServer(homeDir)).toBeNull()
    const info = serverInfo()
    const lock = await acquireHome(homeDir, info)
    expect(await readServerInfo(homeDir)).toEqual(info)
    const error = await rejection(acquireHome(homeDir, serverInfo()))
    expect(error.code).toBe('HOME_IN_USE')
    await lock.release()
  })

  it('refuses a stale takeover guard and names the file', async () => {
    const homeDir = await tempDir('guard-stale')
    await writeFile(join(homeDir, 'server.json'), JSON.stringify(serverInfo({ pid: await deadPid() })))
    const guard = join(homeDir, 'server.json.takeover')
    await writeFile(guard, JSON.stringify({
      pid: await deadPid(),
      startedAt: new Date().toISOString(),
      id: 'x',
    }))
    const error = await rejection(acquireHome(homeDir, serverInfo()))
    expect(error.code).toBe('HOME_IN_USE')
    expect(error.message).toContain(guard)
    expect(error.details).toMatchObject({ mode: 'takeover' })
  })

  it('waits for a live takeover guard', async () => {
    const homeDir = await tempDir('guard-live')
    await writeFile(join(homeDir, 'server.json'), JSON.stringify(serverInfo({ pid: await deadPid() })))
    const guard = join(homeDir, 'server.json.takeover')
    await writeFile(guard, JSON.stringify({
      pid: process.pid,
      startedAt: new Date().toISOString(),
      id: 'x',
    }))
    const pending = acquireHome(homeDir, serverInfo())
    await new Promise(resolve => setImmediate(resolve))
    await rm(guard)
    const lock = await pending
    expect((await readServerInfo(homeDir))?.pid).toBe(process.pid)
    await lock.release()
  })

  it('writes the record as readable JSON', async () => {
    const homeDir = await tempDir('json')
    const lock = await acquireHome(homeDir, serverInfo({ port: 1 }))
    expect(JSON.parse(await readFile(join(homeDir, 'server.json'), 'utf8'))).toMatchObject({ port: 1 })
    await lock.release()
  })
})
