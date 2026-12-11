import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { SidegresError } from '../../../src/errors.ts'
import { ensurePrivateDir } from '../../../src/home/index.ts'
import { DEFAULT_SEED_CACHE_MAX_AGE_DAYS, DEFAULT_SEED_CACHE_MAX_BYTES, parseCacheSize, SeedCache, seedCacheLimits, seedSourceDirName, seedVersionDirName, validateSeedVersion } from '../../../src/seed/cache.ts'
import { seedCacheDir } from '../../../src/seed/cacheDir.ts'
import { seedCacheUsage } from '../../../src/seed/schemas.ts'
import { FakeClock } from '../../helpers/FakeClock.ts'

vi.mock(import('../../../src/home/index.ts'), async (original) => {
  const home = await original()
  return {
    ...home,
    ensurePrivateDir: vi.fn(home.ensurePrivateDir),
  }
})

const { ensurePrivateDir: realEnsurePrivateDir } = await vi.importActual<typeof import('../../../src/home/index.ts')>('../../../src/home/index.ts')

const TMP_ROOT = fileURLToPath(new URL(`../../.tmp/seed-cache-${process.pid}`, import.meta.url))
const SOURCE = 'acme/app-testdata'
const OTHER = 'acme/other-testdata'
const DAY = 24 * 60 * 60 * 1000
const START = Date.parse('2026-01-01T00:00:00.000Z')

let root: string
let clock: FakeClock

function cache(env: Record<string, string> = {}, isAlive: (pid: number) => boolean = () => true) {
  return new SeedCache({ root, env, now: clock.now, isAlive })
}

function fill(bytes: number) {
  return async (dir: string) => {
    await writeFile(join(dir, 'manifest.json'), '{}')
    await writeFile(join(dir, 'data.sql'), 'x'.repeat(Math.max(0, bytes - 2)))
  }
}

async function indexFile() {
  const value: unknown = JSON.parse(await readFile(join(root, 'index.json'), 'utf8'))
  return value
}

async function versions(seedCache: SeedCache, sourceId?: string) {
  return (await seedCache.entries(sourceId)).map(entry => entry.version).sort()
}

beforeEach(async () => {
  root = join(TMP_ROOT, randomUUID())
  clock = new FakeClock()
  clock.advance(START)
})

afterAll(async () => {
  await rm(TMP_ROOT, { recursive: true, force: true })
})

describe('seedCacheDir', () => {
  it('prefers SIDEGRES_SEED_CACHE_DIR, then XDG_CACHE_HOME, then the platform default', () => {
    expect(seedCacheDir({ SIDEGRES_SEED_CACHE_DIR: '/x', XDG_CACHE_HOME: '/xdg' }, 'linux', '/home/u')).toBe('/x')
    expect(seedCacheDir({ SIDEGRES_SEED_CACHE_DIR: '/a/b/../cache/' }, 'linux', '/home/u')).toBe('/a/cache')
    expect(seedCacheDir({ SIDEGRES_SEED_CACHE_DIR: 'rel/cache' }, 'linux', '/home/u')).toBe(join(process.cwd(), 'rel/cache'))
    expect(seedCacheDir({ XDG_CACHE_HOME: '/xdg' }, 'darwin', '/home/u')).toBe('/xdg/sidegres/seeds')
    expect(seedCacheDir({}, 'linux', '/home/u')).toBe('/home/u/.cache/sidegres/seeds')
    expect(seedCacheDir({ SIDEGRES_SEED_CACHE_DIR: '' }, 'darwin', '/Users/u')).toBe('/Users/u/Library/Caches/sidegres/seeds')
    expect(seedCacheDir({ LOCALAPPDATA: 'C:/Users/u/AppData/Local' }, 'win32', 'C:/Users/u')).toBe('C:/Users/u/AppData/Local/sidegres/seeds')
    expect(seedCacheDir({}, 'win32', 'C:/Users/u')).toBe('C:/Users/u/AppData/Local/sidegres/seeds')
  })
})

describe('names and limits', () => {
  it('derives the source directory from a hash', () => {
    expect(seedSourceDirName(SOURCE)).toMatch(/^gh-[0-9a-f]{12}$/)
    expect(seedSourceDirName(SOURCE, 'build')).toMatch(/^build-[0-9a-f]{12}$/)
    expect(seedSourceDirName(SOURCE)).not.toBe(seedSourceDirName(OTHER))
  })

  it.each([
    '../x',
    'a/b',
    '',
    '.',
    '..',
    '.hidden',
    '-D..',
    'v1.partial-1-ab',
    'latest.json',
    'v 1',
  ])('rejects version %j', (version) => {
    expect(() => validateSeedVersion(version)).toThrow(SidegresError)
  })

  it('accepts tag-like versions', () => {
    expect(validateSeedVersion('v2026.01.05_rc-1')).toBe('v2026.01.05_rc-1')
  })

  it('parses SIDEGRES_SEED_CACHE_MAX', () => {
    expect(parseCacheSize('0')).toBe(0)
    expect(parseCacheSize('1500')).toBe(1500)
    expect(parseCacheSize('2KB')).toBe(2048)
    expect(parseCacheSize('1.5 MB')).toBe(1.5 * 1024 * 1024)
    expect(parseCacheSize('2gb')).toBe(2 * 1024 ** 3)
    expect(() => parseCacheSize('lots')).toThrow(SidegresError)
    expect(parseCacheSize('0.0 GB')).toBe(0)
  })

  it('rejects SIDEGRES_SEED_CACHE_MAX values that round to no cap or exceed a safe integer', () => {
    expect(() => parseCacheSize('0.5')).toThrow(/must be 0 or between 1 byte/)
    expect(() => parseCacheSize('0.0000001KB')).toThrow(/must be 0 or between 1 byte/)
    expect(() => parseCacheSize(`${'9'.repeat(20)}GB`)).toThrow(/must be 0 or between 1 byte/)
  })

  it('defaults to 2 GB and reports usage', async () => {
    expect(await cache().usage()).toEqual({ bytes: 0, limitBytes: DEFAULT_SEED_CACHE_MAX_BYTES, sources: 0 })
    expect((await cache({ SIDEGRES_SEED_CACHE_MAX: '0' }).usage()).limitBytes).toBe(0)
  })
})

describe('lookup and publish', () => {
  it('keeps tags that differ only in case in directories that differ beyond case', async () => {
    const seedCache = cache()
    const upper = await seedCache.publish(SOURCE, 'V1', fill(10))
    const lower = await seedCache.publish(SOURCE, 'v1', fill(20))
    expect(upper.dir.toLowerCase()).not.toBe(lower.dir.toLowerCase())
    expect((await seedCache.lookup(SOURCE, 'v1'))?.entry.bytes).toBe(20)
    await rm(join(root, 'index.json'))
    expect(await versions(seedCache)).toEqual(['V1', 'v1'])
  })

  it('does not adopt a version directory whose name does not belong to the tag', async () => {
    const seedCache = cache()
    const hit = await seedCache.publish(SOURCE, 'V1', fill(10))
    const foreign = join(root, seedSourceDirName(SOURCE), 'v1-00000000')
    await mkdir(foreign)
    await writeFile(join(foreign, 'data.sql'), 'foreign')
    await rm(join(root, 'index.json'))
    expect(await versions(seedCache)).toEqual(['V1'])
    expect((await seedCache.lookup(SOURCE, 'V1'))?.dir).toBe(hit.dir)
  })

  it('measures an adopted unindexed directory, not the discarded copy', async () => {
    const seedCache = cache()
    const first = await seedCache.publish(SOURCE, 'v1', fill(100))
    const index = z.looseObject({
      entries: z.array(z.unknown()),
    }).parse(await indexFile())
    await writeFile(join(root, 'index.json'), JSON.stringify({ ...index, entries: [] }))
    const adopted = await seedCache.publish(SOURCE, 'v1', fill(10))
    expect(adopted.dir).toBe(first.dir)
    expect(adopted.entry.bytes).toBe(100)
    expect((await seedCache.usage()).bytes).toBe(100)
  })

  it('publishes by rename and finds the entry again', async () => {
    const seedCache = cache()
    expect(await seedCache.lookup(SOURCE, 'v1')).toBeNull()
    const hit = await seedCache.publish(SOURCE, 'v1', fill(100))
    expect(hit.dir).toBe(join(root, seedSourceDirName(SOURCE), seedVersionDirName('v1')))
    expect(hit.entry).toMatchObject({
      sourceId: SOURCE,
      version: 'v1',
      bytes: 100,
      kind: 'release',
      path: `${seedSourceDirName(SOURCE)}/${seedVersionDirName('v1')}`,
    })
    expect((await readdir(join(root, seedSourceDirName(SOURCE)))).filter(name => name.includes('.partial-'))).toEqual([])
    expect(await readFile(join(hit.dir, 'manifest.json'), 'utf8')).toBe('{}')
    expect(await indexFile()).toMatchObject({
      schemaVersion: 1,
      entries: [
        { version: 'v1' },
      ],
    })
    expect(await seedCache.usage()).toEqual({ bytes: 100, limitBytes: DEFAULT_SEED_CACHE_MAX_BYTES, sources: 1 })
  })

  it('touches lastUsedAt on lookup', async () => {
    const seedCache = cache()
    await seedCache.publish(SOURCE, 'v1', fill(10))
    clock.advance(DAY)
    const hit = await seedCache.lookup(SOURCE, 'v1')
    expect(hit?.entry.lastUsedAt).toBe(new Date(START + DAY).toISOString())
    expect(hit?.entry.createdAt).toBe(new Date(START).toISOString())
  })

  it('drops an entry whose directory vanished', async () => {
    const seedCache = cache()
    const hit = await seedCache.publish(SOURCE, 'v1', fill(10))
    await rm(hit.dir, { recursive: true })
    expect(await seedCache.lookup(SOURCE, 'v1')).toBeNull()
    expect(await seedCache.entries()).toEqual([])
  })

  it('a losing publish deletes its copy and returns the winner', async () => {
    const seedCache = cache()
    const first = await seedCache.publish(SOURCE, 'v1', async (dir) => {
      await writeFile(join(dir, 'manifest.json'), 'winner')
    })
    const second = await seedCache.publish(SOURCE, 'v1', async (dir) => {
      await writeFile(join(dir, 'manifest.json'), 'loser')
    })
    expect(second.dir).toBe(first.dir)
    expect(await readFile(join(second.dir, 'manifest.json'), 'utf8')).toBe('winner')
    expect(await readdir(join(root, seedSourceDirName(SOURCE)))).toEqual([
      '.source.json',
      seedVersionDirName('v1'),
    ])
  })

  it('removes the partial directory when fill fails', async () => {
    await expect(cache().publish(SOURCE, 'v1', async () => {
      throw new Error('download failed')
    })).rejects.toThrow('download failed')
    expect(await readdir(join(root, seedSourceDirName(SOURCE)))).toEqual(['.source.json'])
  })

  it('rebuilds a corrupt index from the directories', async () => {
    const seedCache = cache()
    await seedCache.publish(SOURCE, 'v1', fill(10))
    await seedCache.publish(OTHER, 'v2', fill(20), 'build')
    await writeFile(join(root, 'index.json'), '{ not json')
    expect(await seedCache.lookup(SOURCE, 'v1')).toMatchObject({
      entry: { sourceId: SOURCE, bytes: 10, kind: 'release' },
    })
    expect(await seedCache.lookup(OTHER, 'v2', 'build')).toMatchObject({
      entry: { sourceId: OTHER, bytes: 20, kind: 'build' },
    })
    expect(await indexFile()).toMatchObject({ schemaVersion: 1 })
  })
})

describe('usage without the lock', () => {
  it('reads the index while another process holds index.lock', async () => {
    const seedCache = cache()
    await seedCache.publish(SOURCE, 'v1', fill(10))
    await writeFile(join(root, 'index.lock'), JSON.stringify({
      pid: process.pid + 100_000,
      startedAt: new Date(START).toISOString(),
      id: 'x',
    }))
    expect(await seedCache.usage()).toEqual({ bytes: 10, limitBytes: DEFAULT_SEED_CACHE_MAX_BYTES, sources: 1 })
  })

  it('counts a missing or invalid index as empty and writes nothing', async () => {
    expect(await cache().usage()).toMatchObject({ bytes: 0, sources: 0 })
    expect(existsSync(root)).toBe(false)
    const seedCache = cache()
    await seedCache.publish(SOURCE, 'v1', fill(10))
    await writeFile(join(root, 'index.json'), '{ broken')
    expect(await seedCache.usage()).toMatchObject({ bytes: 0, sources: 0 })
    expect(await readFile(join(root, 'index.json'), 'utf8')).toBe('{ broken')
  })

  it('seedCacheUsage (status) uses it', async () => {
    const seedCache = cache()
    await seedCache.publish(SOURCE, 'v1', fill(10))
    await writeFile(join(root, 'index.lock'), JSON.stringify({
      pid: process.pid + 100_000,
      startedAt: new Date(START).toISOString(),
      id: 'x',
    }))
    vi.stubEnv('SIDEGRES_SEED_CACHE_DIR', root)
    try {
      expect(await seedCacheUsage()).toEqual({ bytes: 10, limitBytes: DEFAULT_SEED_CACHE_MAX_BYTES, sources: 1 })
    }
    finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('index.lock', () => {
  it('waits for a live holder', async () => {
    let seen: () => void = () => {}
    const checked = new Promise<void>((resolve) => {
      seen = resolve
    })
    const seedCache = cache({}, () => {
      seen()
      return true
    })
    await mkdir(root, { recursive: true, mode: 0o700 })
    const lock = join(root, 'index.lock')
    await writeFile(lock, JSON.stringify({
      pid: process.pid + 100_000,
      startedAt: new Date(START).toISOString(),
      id: 'x',
    }))
    let done = false
    const pending = seedCache.lookup(SOURCE, 'v1').then(() => {
      done = true
    })
    await checked
    expect(done).toBe(false)
    await rm(lock)
    await pending
    expect(done).toBe(true)
  })

  it('writes latest.json under the lock, so a background attempt keeps a newer tag', async () => {
    let seen: () => void = () => {}
    const checked = new Promise<void>((resolve) => {
      seen = resolve
    })
    const seedCache = cache({}, () => {
      seen()
      return true
    })
    await seedCache.writeLatest(SOURCE, 'v1')
    const lock = join(root, 'index.lock')
    await writeFile(lock, JSON.stringify({
      pid: process.pid + 100_000,
      startedAt: new Date(START).toISOString(),
      id: 'x',
    }))
    let done = false
    const pending = seedCache.writeLatest(SOURCE, 'v2').then(() => {
      done = true
    })
    await checked
    expect(done).toBe(false)
    expect(await seedCache.readLatest(SOURCE)).toMatchObject({ tag: 'v1' })
    await rm(lock)
    await pending
    clock.advance(DAY)
    expect(await seedCache.claimLatestAttempt(SOURCE, 1000)).toBe(true)
    expect(await seedCache.readLatest(SOURCE)).toMatchObject({ tag: 'v2' })
  })

  it('keeps the latest tag of the later request when answers arrive out of order', async () => {
    const seedCache = cache()
    const early = seedCache.requestTime()
    clock.advance(1000)
    const late = seedCache.requestTime()
    await seedCache.writeLatest(SOURCE, 'v2', late)
    expect(await seedCache.writeLatest(SOURCE, 'v1', early)).toMatchObject({ tag: 'v2' })
    expect(await seedCache.readLatest(SOURCE)).toMatchObject({ tag: 'v2', checkedAt: late })
  })

  it('takes over a lock of a dead pid', async () => {
    const seedCache = cache({}, () => false)
    await mkdir(root, { recursive: true, mode: 0o700 })
    await writeFile(join(root, 'index.lock'), JSON.stringify({
      pid: process.pid + 100_000,
      startedAt: new Date(START).toISOString(),
      id: 'x',
    }))
    expect(await seedCache.lookup(SOURCE, 'v1')).toBeNull()
    expect(existsSync(join(root, 'index.lock'))).toBe(false)
  })

  it('takes over a lock of another host older than 30 s', async () => {
    const seedCache = cache()
    await mkdir(root, { recursive: true, mode: 0o700 })
    await writeFile(join(root, 'index.lock'), JSON.stringify({
      pid: process.pid + 100_000,
      host: 'other-host.invalid',
      startedAt: new Date(START - 31_000).toISOString(),
      id: 'x',
    }))
    expect(await seedCache.lookup(SOURCE, 'v1')).toBeNull()
  })

  it('keeps the lock of a live holder on this host past 30 s', async () => {
    let seen: () => void = () => {}
    const checked = new Promise<void>((resolve) => {
      seen = resolve
    })
    const seedCache = cache({}, () => {
      seen()
      return true
    })
    await mkdir(root, { recursive: true, mode: 0o700 })
    const lock = join(root, 'index.lock')
    await writeFile(lock, JSON.stringify({
      pid: process.pid + 100_000,
      startedAt: new Date(START - 31_000).toISOString(),
      id: 'x',
    }))
    let done = false
    const pending = seedCache.lookup(SOURCE, 'v1').then(() => {
      done = true
    })
    await Promise.race([checked, pending])
    expect(done).toBe(false)
    expect(existsSync(lock)).toBe(true)
    await rm(lock)
    await pending
  })

  it('times a lock from its acquisition, not from the first attempt', async () => {
    await cache().publish(SOURCE, 'v1', fill(10))
    const lock = join(root, 'index.lock')
    const holder = z.object({
      pid: z.number(),
      startedAt: z.string(),
    })
    const ownLocks: string[] = []
    let seen: () => void = () => {}
    const checked = new Promise<void>((resolve) => {
      seen = resolve
    })
    const seedCache = new SeedCache({
      root,
      env: {},
      now: () => {
        const raw = existsSync(lock)
          ? holder.safeParse(JSON.parse(readFileSync(lock, 'utf8')))
          : null
        if (raw?.success === true && raw.data.pid === process.pid)
          ownLocks.push(raw.data.startedAt)
        return clock.now()
      },
      isAlive: () => {
        seen()
        return true
      },
    })
    await writeFile(lock, JSON.stringify({
      pid: process.pid + 100_000,
      startedAt: new Date(START).toISOString(),
      id: 'x',
    }))
    const pending = seedCache.lookup(SOURCE, 'v1')
    await checked
    clock.advance(31_000)
    await rm(lock)
    expect(await pending).not.toBeNull()
    expect(ownLocks.at(-1)).toBe(new Date(START + 31_000).toISOString())
  })
})

describe('evict', () => {
  it('keeps 2 releases and 1 build per source, never the kept entry', async () => {
    const seedCache = cache()
    for (const version of ['v1', 'v2', 'v3', 'v4']) {
      await seedCache.publish(SOURCE, version, fill(10))
      clock.advance(1000)
    }
    await seedCache.publish(SOURCE, 'b1', fill(10), 'build')
    clock.advance(1000)
    await seedCache.publish(SOURCE, 'b2', fill(10), 'build')
    await seedCache.publish(OTHER, 'v1', fill(10))

    const result = await seedCache.evict({
      keep: { sourceId: SOURCE, version: 'v1' },
    })
    expect(result).toEqual({ removedEntries: 3, removedBytes: 30 })
    expect(await versions(seedCache, SOURCE)).toEqual(['b2', 'v1', 'v4'])
    expect(await versions(seedCache, OTHER)).toEqual(['v1'])
    expect(existsSync(join(root, seedSourceDirName(SOURCE), 'v2'))).toBe(false)
  })

  it('removes entries unused for longer than the max age', async () => {
    const seedCache = cache({ SIDEGRES_SEED_CACHE_MAX_AGE_DAYS: '10' })
    await seedCache.publish(SOURCE, 'v1', fill(10))
    await seedCache.publish(OTHER, 'v1', fill(10))
    await seedCache.publish(OTHER, 'v2', fill(10))
    clock.advance(9 * DAY)
    await seedCache.lookup(OTHER, 'v1')
    clock.advance(2 * DAY)
    await seedCache.evict({
      keep: { sourceId: OTHER, version: 'v2' },
    })
    expect(await versions(seedCache, SOURCE)).toEqual([])
    expect(await versions(seedCache, OTHER)).toEqual(['v1', 'v2'])
  })

  it('defaults to 30 days', async () => {
    const seedCache = cache()
    await seedCache.publish(SOURCE, 'v1', fill(10))
    clock.advance(29 * DAY)
    await seedCache.evict()
    expect(await versions(seedCache)).toEqual(['v1'])
    clock.advance(2 * DAY)
    await seedCache.evict()
    expect(await versions(seedCache)).toEqual([])
  })

  it('removes least recently used entries above the size cap', async () => {
    const seedCache = cache({ SIDEGRES_SEED_CACHE_MAX: '250' })
    await seedCache.publish(SOURCE, 'v1', fill(100))
    clock.advance(1000)
    await seedCache.publish(OTHER, 'v1', fill(100))
    clock.advance(1000)
    await seedCache.publish('acme/third', 'v1', fill(100))
    clock.advance(1000)
    await seedCache.lookup(SOURCE, 'v1')
    await seedCache.evict({
      keep: { sourceId: 'acme/third', version: 'v1' },
    })
    expect((await seedCache.entries()).map(entry => entry.sourceId).sort()).toEqual([SOURCE, 'acme/third'])
  })

  it('has no cap with SIDEGRES_SEED_CACHE_MAX=0', async () => {
    const seedCache = cache({ SIDEGRES_SEED_CACHE_MAX: '0' })
    await seedCache.publish(SOURCE, 'v1', fill(1000))
    await seedCache.publish(OTHER, 'v1', fill(1000))
    await seedCache.evict()
    expect(await seedCache.entries()).toHaveLength(2)
  })

  it('removes orphans and partial directories older than 1 h', async () => {
    const seedCache = cache({}, pid => pid !== 1)
    const hit = await seedCache.publish(SOURCE, 'v1', fill(10))
    const sourceDir = join(root, seedSourceDirName(SOURCE))
    const orphan = join(sourceDir, 'v0')
    const oldPartial = join(sourceDir, 'v2.partial-1-aaaa')
    const freshPartial = join(sourceDir, 'v3.partial-1-bbbb')
    for (const dir of [orphan, oldPartial, freshPartial]) {
      await mkdir(dir)
      await writeFile(join(dir, 'f'), 'xxxx')
    }
    const realNow = Date.now()
    clock.advance(realNow - START)
    const old = new Date(realNow - 61 * 60 * 1000)
    await utimes(oldPartial, old, old)
    await seedCache.lookup(SOURCE, 'v1')

    expect(await seedCache.evict()).toEqual({ removedEntries: 0, removedBytes: 8 })
    expect(existsSync(hit.dir)).toBe(true)
    expect(existsSync(orphan)).toBe(false)
    expect(existsSync(oldPartial)).toBe(false)
    expect(existsSync(freshPartial)).toBe(true)
    expect((await readdir(sourceDir)).filter(name => name.startsWith('.trash-'))).toEqual([])
  })

  it('keeps an old partial while its process is alive', async () => {
    const livePid = process.pid + 100_000
    const seedCache = cache({}, pid => pid === livePid)
    await seedCache.publish(SOURCE, 'v1', fill(10))
    const sourceDir = join(root, seedSourceDirName(SOURCE))
    const live = join(sourceDir, `v2.partial-${livePid}-aaaa`)
    const dead = join(sourceDir, `v2.partial-${livePid + 1}-bbbb`)
    const realNow = Date.now()
    clock.advance(realNow - START)
    await seedCache.lookup(SOURCE, 'v1')
    const old = new Date(realNow - 2 * 60 * 60 * 1000)
    for (const dir of [live, dead]) {
      await mkdir(dir)
      await utimes(dir, old, old)
    }
    await seedCache.evict()
    expect(existsSync(live)).toBe(true)
    expect(existsSync(dead)).toBe(false)
  })

  it('sweeps trash left by dead processes, not by live ones', async () => {
    const livePid = process.pid + 100_000
    const seedCache = cache({}, pid => pid === livePid)
    await seedCache.publish(SOURCE, 'v1', fill(10))
    const sourceDir = join(root, seedSourceDirName(SOURCE))
    const liveTrash = join(sourceDir, `.trash-${livePid}-aaaa`)
    const deadTrash = join(sourceDir, `.trash-${livePid + 1}-bbbb`)
    const rootTrash = join(root, `.trash-${livePid + 1}-cccc`)
    for (const dir of [liveTrash, deadTrash, rootTrash])
      await mkdir(dir)
    expect(await seedCache.evict()).toEqual({ removedBytes: 0, removedEntries: 0 })
    expect(existsSync(liveTrash)).toBe(true)
    expect(existsSync(deadTrash)).toBe(false)
    expect(existsSync(rootTrash)).toBe(false)
  })
})

describe('publish against prune --all', () => {
  it('recreates the source directory once when it vanished', async () => {
    const seedCache = cache()
    await seedCache.publish(SOURCE, 'v0', fill(10))
    const sourceDir = join(root, seedSourceDirName(SOURCE))
    let removed = false
    vi.mocked(ensurePrivateDir).mockImplementation(async (dir, deps) => {
      await realEnsurePrivateDir(dir, deps)
      if (!removed && dir === sourceDir) {
        removed = true
        await rm(sourceDir, { recursive: true, force: true })
      }
    })
    try {
      const hit = await seedCache.publish(SOURCE, 'v1', fill(10))
      expect(removed).toBe(true)
      expect(existsSync(join(hit.dir, 'manifest.json'))).toBe(true)
      expect(existsSync(join(sourceDir, '.source.json'))).toBe(true)
    }
    finally {
      vi.mocked(ensurePrivateDir).mockImplementation(realEnsurePrivateDir)
    }
  })
})

describe('publish against prune', () => {
  it('reserves the partial directory under the lock and fills it outside', async () => {
    let seen: () => void = () => {}
    const checked = new Promise<void>((resolve) => {
      seen = resolve
    })
    const seedCache = cache({}, () => {
      seen()
      return true
    })
    await mkdir(root, { recursive: true, mode: 0o700 })
    const lock = join(root, 'index.lock')
    await writeFile(lock, JSON.stringify({
      pid: process.pid + 100_000,
      startedAt: new Date(START).toISOString(),
      id: 'x',
    }))
    let filled = false
    let lockedWhileFilling = true
    const pending = seedCache.publish(SOURCE, 'v1', async (dir) => {
      filled = true
      lockedWhileFilling = existsSync(lock)
      await fill(10)(dir)
    })
    await checked
    expect(filled).toBe(false)
    expect(existsSync(join(root, seedSourceDirName(SOURCE)))).toBe(false)
    await rm(lock)
    await pending
    expect(filled).toBe(true)
    expect(lockedWhileFilling).toBe(false)
  })
})

describe('untrusted index', () => {
  it('ignores stored paths and rebuilds an index that points outside the cache', async () => {
    const seedCache = cache({ SIDEGRES_SEED_CACHE_MAX: '1' })
    const outside = join(root, '..', `outside-${randomUUID()}`)
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'keep'), 'x')
    await seedCache.publish(SOURCE, 'v1', fill(10))
    const at = new Date(START).toISOString()
    const evil = (path: string, version = 'v1') => ({
      sourceId: SOURCE,
      version,
      path,
      bytes: 10,
      createdAt: at,
      lastUsedAt: at,
      kind: 'release',
    })
    for (const entry of [
      evil('../../outside'),
      evil(`${seedSourceDirName(SOURCE)}/..`, '..'),
    ]) {
      await writeFile(join(root, 'index.json'), JSON.stringify({
        schemaVersion: 1,
        entries: [entry],
      }))
      const hit = await seedCache.lookup(SOURCE, 'v1')
      expect(hit?.dir).toBe(join(root, seedSourceDirName(SOURCE), seedVersionDirName('v1')))
      expect(hit?.entry.path).toBe(`${seedSourceDirName(SOURCE)}/${seedVersionDirName('v1')}`)
    }
    await writeFile(join(root, 'index.json'), JSON.stringify({
      schemaVersion: 1,
      entries: [
        evil(`../${outside.split('/').at(-1)}`),
      ],
    }))
    await seedCache.evict()
    expect(existsSync(join(outside, 'keep'))).toBe(true)
    await rm(outside, { recursive: true, force: true })
  })
})

describe.skipIf(process.platform === 'win32')('permissions', () => {
  it('creates private directories and refuses a group-readable root', async () => {
    const seedCache = cache()
    const hit = await seedCache.publish(SOURCE, 'v1', fill(10))
    expect((await stat(root)).mode & 0o777).toBe(0o700)
    expect((await stat(join(hit.dir, '..'))).mode & 0o777).toBe(0o700)
    await chmod(root, 0o755)
    await expect(seedCache.lookup(SOURCE, 'v1')).rejects.toMatchObject({
      code: 'SEED_FAILED',
      details: { dir: root, phase: 'cache' },
      message: expect.stringMatching(new RegExp(`Hint: chmod 700 ${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.$`)),
    })
  })
})

describe('prune', () => {
  it('without all applies the eviction rules', async () => {
    const seedCache = cache()
    await seedCache.publish(SOURCE, 'v1', fill(10))
    clock.advance(31 * DAY)
    expect(await seedCache.prune()).toEqual({ removedBytes: 10, removedEntries: 1 })
  })

  it('with all empties the cache', async () => {
    const seedCache = cache()
    await seedCache.publish(SOURCE, 'v1', fill(10))
    await seedCache.publish(OTHER, 'v1', fill(20))
    expect(await seedCache.prune({ all: true })).toEqual({ removedBytes: 30, removedEntries: 2 })
    expect(await seedCache.usage()).toEqual({ bytes: 0, limitBytes: DEFAULT_SEED_CACHE_MAX_BYTES, sources: 0 })
    expect((await readdir(root)).sort()).toEqual(['index.json'])
  })

  it('with all keeps a partial that is still being filled', async () => {
    const seedCache = cache()
    await seedCache.publish(SOURCE, 'v1', fill(10))
    const sourceDir = join(root, seedSourceDirName(SOURCE))
    const partial = join(sourceDir, `v2.partial-${process.pid}-abcd`)
    await mkdir(partial)
    expect(await seedCache.prune({ all: true })).toEqual({ removedBytes: 10, removedEntries: 1 })
    expect((await readdir(sourceDir)).sort()).toEqual(['.source.json', `v2.partial-${process.pid}-abcd`])
  })

  it('on a missing cache does nothing', async () => {
    expect(await cache().prune({ all: true })).toEqual({ removedBytes: 0, removedEntries: 0 })
    expect(existsSync(root)).toBe(false)
  })
})

describe('seedCacheLimits', () => {
  it('treats a blank max age as unset', () => {
    expect(seedCacheLimits({ SIDEGRES_SEED_CACHE_MAX_AGE_DAYS: '  ' }).maxAgeDays).toBe(DEFAULT_SEED_CACHE_MAX_AGE_DAYS)
  })
})
