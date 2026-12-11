import type { ResolveContext, SeedDefinition } from '../../../src/seed/define.ts'
import type { FakeGhMode } from '../../helpers/github/fakeGh.ts'
import type { FakeReleases } from '../../helpers/github/fixtures.ts'
import type { FakeGithubServer } from '../../helpers/github/server.ts'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { join } from 'pathe'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { silentLogger } from '../../../src/logger.ts'
import { createGithubRelease, githubRelease } from '../../../src/seed/adapters/githubRelease.ts'
import { SeedCache, seedSourceDirName, seedVersionDirName } from '../../../src/seed/cache.ts'
import { MANIFEST_MAX_BYTES } from '../../../src/seed/manifest.ts'
import { createFakeGh } from '../../helpers/github/fakeGh.ts'
import { startFakeGithub } from '../../helpers/github/server.ts'
import { harness, HEAVY_TIMEOUT_MS, rejection, seedDirs } from './helpers.ts'

const hashed = vi.hoisted(() => ({ calls: 0 }))

vi.mock('../../../src/seed/manifest.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/seed/manifest.ts')>()
  return {
    ...original,
    verifyAssets: (...args: Parameters<typeof original.verifyAssets>) => {
      hashed.calls++
      return original.verifyAssets(...args)
    },
  }
})

const FIXTURE = join(import.meta.dirname, '../../fixtures/seed/basic')
const REPO = 'acme/app-testdata'
const PRIVATE = 'acme/private-testdata'
const SOURCE_ID = `gh:${REPO}`
const FILES = [
  'manifest.json',
  'structure.sql',
  'data.sql',
  'refresh.sql',
  'verify.sql',
]
const PARAMS = { 'demo.target_date': '2026-06-03' }

let fixture: Record<string, string>
let server: FakeGithubServer
let releases: FakeReleases

/** The fixture with a larger `data.sql` and a manifest that lists it. */
function padded(files: Record<string, string>): Record<string, string> {
  const data = `${files['data.sql'] ?? ''}${'-- pad\n'.repeat(1000)}`
  const manifest = z.looseObject({
    assets: z.array(z.looseObject({
      name: z.string(),
    })),
  }).parse(JSON.parse(files['manifest.json'] ?? ''))
  manifest.assets = manifest.assets.map(asset => asset.name === 'data.sql'
    ? {
        ...asset,
        bytes: Buffer.byteLength(data),
        sha256: createHash('sha256').update(data).digest('hex'),
      }
    : asset)
  return {
    ...files,
    'data.sql': data,
    'manifest.json': JSON.stringify(manifest),
  }
}

async function readFixture() {
  const files: Record<string, string> = {}
  for (const name of FILES)
    files[name] = await readFile(join(FIXTURE, name), 'utf8')
  return files
}

function context(warnings: string[] = [], version?: string): ResolveContext {
  return {
    offline: false,
    signal: new AbortController().signal,
    progress: () => {},
    logger: {
      ...silentLogger,
      warn: (message: string) => warnings.push(message),
    },
    configDir: process.cwd(),
    ...(version === undefined
      ? {}
      : { version }),
  }
}

async function setup(options: { version?: string, repo?: `${string}/${string}`, env?: NodeJS.ProcessEnv } = {}) {
  const cacheDir = join(await seedDirs.create('gh-cache'), 'cache')
  const definition: SeedDefinition = createGithubRelease(options.repo ?? REPO, {
    params: PARAMS,
    ...(options.version === undefined
      ? {}
      : { version: options.version }),
  }, {
    apiBaseUrl: server.url,
    cacheDir,
    env: options.env ?? { PATH: '' },
  })
  return {
    cacheDir,
    definition,
    cache: new SeedCache({ root: cacheDir, env: {} }),
  }
}

function apiRequests() {
  return server.requests.filter(request => request.path.startsWith('/repos/')).map(request => request.path)
}

function downloads() {
  return server.requests.filter(request => request.path.startsWith('/download/')).map(request => request.path.split('/').slice(-2).join('/'))
}

beforeAll(async () => {
  fixture = await readFixture()
  releases = {
    [REPO]: {
      latest: 'v2',
      tags: {
        v1: fixture,
        v2: fixture,
        v3: fixture,
        latest: fixture,
        vbig: padded(fixture),
        vbad: { ...fixture, 'data.sql': `${fixture['data.sql']}-- tampered\n` },
        vnomanifest: { 'data.sql': 'SELECT 1;' },
        vhuge: {
          ...fixture,
          'manifest.json': JSON.stringify({
            pad: 'x'.repeat(MANIFEST_MAX_BYTES),
          }),
        },
      },
    },
  }
  server = await startFakeGithub(releases)
})

beforeEach(() => {
  server.requests.length = 0
  server.statuses.clear()
  server.silent.clear()
  server.stalled.clear()
})

afterAll(async () => {
  await server.close()
  await seedDirs.cleanup()
})

describe('githubRelease definition', () => {
  it('is versioned with label = repo and sourceId gh:<repo>', async () => {
    const { definition } = await setup()
    expect(definition).toMatchObject({ label: REPO, sourceId: SOURCE_ID, versioned: true })
    expect(definition.pinnedVersion).toBeUndefined()
  })

  it('exposes a pinned version for the start-time hint', () => {
    expect(githubRelease(REPO, { version: 'v2026.01.05-test' }).pinnedVersion).toBe('v2026.01.05-test')
  })

  it('rejects an invalid repo or version', () => {
    // @ts-expect-error runtime check of an untyped config value
    expect(() => githubRelease('acme')).toThrow(/repo must be/)
    expect(() => githubRelease('acme/-x')).toThrow(/repo must be/)
    expect(() => githubRelease(REPO, { version: '-D..' })).toThrow(/version must be/)
  })
})

describe('resolve', () => {
  it('latest: resolves online, writes latest.json, downloads manifest first, publishes to the cache', async () => {
    const { definition, cache, cacheDir } = await setup()
    const resolved = await definition.resolve(context())
    expect(resolved).toMatchObject({ version: 'v2', fromCache: false, newerVersion: null })
    expect(resolved.dir).toBe(join(cacheDir, seedSourceDirName(SOURCE_ID), seedVersionDirName('v2')))
    expect(resolved.manifest?.files).toEqual({ refresh: 'refresh.sql', verify: 'verify.sql', manifest: 'manifest.json' })
    expect(apiRequests()).toEqual([`/repos/${REPO}/releases/latest`])
    expect(downloads()).toEqual([
      'v2/manifest.json',
      'v2/structure.sql',
      'v2/data.sql',
      'v2/refresh.sql',
      'v2/verify.sql',
    ])
    expect(await cache.readLatest(SOURCE_ID)).toMatchObject({ tag: 'v2' })
    expect((await cache.entries(SOURCE_ID)).map(entry => entry.version)).toEqual(['v2'])

    server.requests.length = 0
    expect((await definition.resolve(context())).version).toBe('v2')
    expect(apiRequests()).toEqual([`/repos/${REPO}/releases/latest`])
    expect(downloads()).toEqual([])
  })

  it('reports the checksum phase once per download', async () => {
    const { definition } = await setup()
    const phases: string[] = []
    await definition.resolve({
      ...context(),
      progress: phase => phases.push(phase),
    })
    expect(phases.filter(phase => phase === 'checksum')).toHaveLength(1)
  })

  it('hashes a fresh download once and still verifies a cache hit', async () => {
    const { definition } = await setup()
    hashed.calls = 0
    await definition.resolve(context())
    expect(hashed.calls).toBe(1)
    hashed.calls = 0
    await definition.resolve(context())
    expect(hashed.calls).toBe(1)
  })

  it('pinned tag in the cache needs no network', async () => {
    const { definition } = await setup({ version: 'v1' })
    expect((await definition.resolve(context())).version).toBe('v1')
    expect(apiRequests()).toEqual([`/repos/${REPO}/releases/tags/v1`])
    server.requests.length = 0
    server.statuses.set('/', 502)
    expect((await definition.resolve(context())).version).toBe('v1')
    expect(server.requests).toEqual([])
  })

  it('resolveContext.version overrides the configured version exactly', async () => {
    const { definition } = await setup({ version: 'v1' })
    expect((await definition.resolve(context([], 'v3'))).version).toBe('v3')
    expect(apiRequests()).toEqual([`/repos/${REPO}/releases/tags/v3`])
  })

  it('a requested tag named latest resolves that exact release, not the moving latest', async () => {
    const { definition } = await setup()
    expect((await definition.resolve(context([], 'latest'))).version).toBe('latest')
    expect(apiRequests()).toEqual([`/repos/${REPO}/releases/tags/latest`])
  })

  it('offline: falls back to the newest cached release with a warning', async () => {
    const { definition, cache } = await setup()
    await definition.resolve(context([], 'v1'))
    await definition.resolve(context([], 'v3'))
    server.statuses.set('/', 503)
    const warnings: string[] = []
    const resolved = await definition.resolve(context(warnings))
    expect(resolved).toMatchObject({ version: 'v3', fromCache: true })
    expect(warnings).toEqual(['seed source unreachable, using cached v3'])
    expect(await cache.readLatest(SOURCE_ID)).toBeNull()
  })

  it('offline: prefers the cached tag latest.json names', async () => {
    const { definition, cache } = await setup()
    await definition.resolve(context([], 'v1'))
    await definition.resolve(context([], 'v3'))
    await cache.writeLatest(SOURCE_ID, 'v1')
    server.statuses.set('/', 503)
    const warnings: string[] = []
    expect(await definition.resolve(context(warnings))).toMatchObject({ version: 'v1', fromCache: true })
    expect(warnings).toEqual(['seed source unreachable, using cached v1'])
  })

  it('latest: an unreachable asset download falls back to the cache too', async () => {
    const { definition } = await setup()
    await definition.resolve(context([], 'v1'))
    server.statuses.set(`/download/${REPO}/v2/`, 503)
    const warnings: string[] = []
    expect(await definition.resolve(context(warnings))).toMatchObject({ version: 'v1', fromCache: true })
    expect(warnings).toEqual(['seed source unreachable, using cached v1'])
  })

  it('offline with nothing cached: SEED_SOURCE_UNAVAILABLE', async () => {
    const { definition } = await setup()
    server.statuses.set('/', 503)
    const error = await rejection(definition.resolve(context()))
    expect(error).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      details: { offline: true },
    })
  })

  it('a pinned tag offline needs that exact tag in the cache', async () => {
    const { definition } = await setup()
    await definition.resolve(context([], 'v1'))
    server.statuses.set('/', 503)
    const error = await rejection(definition.resolve(context([], 'v3')))
    expect(error).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      details: { offline: true },
    })
  })

  it('checksum mismatch: nothing is published', async () => {
    const { definition, cache, cacheDir } = await setup({ version: 'vbad' })
    const error = await rejection(definition.resolve(context()))
    expect(error.code).toBe('SEED_CHECKSUM_MISMATCH')
    expect(await cache.entries(SOURCE_ID)).toEqual([])
    expect(await readdir(join(cacheDir, seedSourceDirName(SOURCE_ID)))).toEqual(['.source.json'])
  })

  it('a release without manifest.json is invalid', async () => {
    const { definition } = await setup({ version: 'vnomanifest' })
    expect((await rejection(definition.resolve(context()))).code).toBe('SEED_MANIFEST_INVALID')
  })

  it('refuses a manifest asset over 1 MB before downloading it', async () => {
    const { definition } = await setup({ version: 'vhuge' })
    const error = await rejection(definition.resolve(context()))
    expect(error.code).toBe('SEED_MANIFEST_INVALID')
    expect(error.message).toContain('the limit is 1048576 bytes')
    expect(downloads()).toEqual([])
  })

  it('evicts after a successful resolve and keeps the entry in use', async () => {
    const { definition, cache } = await setup()
    for (const tag of ['v1', 'v3', 'v2'])
      await definition.resolve(context([], tag))
    await definition.resolve(context([], 'v1'))
    const versions = (await cache.entries(SOURCE_ID)).map(entry => entry.version).sort()
    expect(versions).toHaveLength(2)
    expect(versions).toContain('v1')
  })
})

describe.skipIf(process.platform === 'win32')('private repository through gh', () => {
  it('resolves and downloads via gh after a 404', async () => {
    const gh = await createFakeGh(await seedDirs.create('fake-gh'), {
      [PRIVATE]: {
        latest: 'v9',
        tags: { v9: fixture },
      },
    })
    server.statuses.set(`/repos/${PRIVATE}`, 404)
    const { definition } = await setup({
      repo: PRIVATE,
      env: gh.env(),
    })
    const resolved = await definition.resolve(context())
    expect(resolved).toMatchObject({ version: 'v9', fromCache: false })
    expect((await readdir(resolved.dir)).sort()).toEqual([...FILES].sort())
    const calls = (await readFile(gh.log, 'utf8')).trim().split('\n')
    expect(calls).toHaveLength(1 + FILES.length)
  })

  it('without gh falls back to the cache like offline', async () => {
    const gh = await createFakeGh(await seedDirs.create('fake-gh'), {
      [PRIVATE]: {
        latest: 'v9',
        tags: { v9: fixture },
      },
    })
    server.statuses.set(`/repos/${PRIVATE}`, 404)
    const { cacheDir } = await setup({
      repo: PRIVATE,
      env: gh.env(),
    })
    const first = createGithubRelease(PRIVATE, { params: PARAMS }, {
      apiBaseUrl: server.url,
      cacheDir,
      env: gh.env(),
    })
    await first.resolve(context())
    const offline = createGithubRelease(PRIVATE, { params: PARAMS }, {
      apiBaseUrl: server.url,
      cacheDir,
      env: gh.missingEnv(),
    })
    const warnings: string[] = []
    expect(await offline.resolve(context(warnings))).toMatchObject({ version: 'v9', fromCache: true })
    expect(warnings).toEqual(['seed source unreachable, using cached v9'])
  })
})

describe.skipIf(process.platform === 'win32')('unhealthy gh', () => {
  const cases: { mode: FakeGhMode, idleTimeoutMs: number | undefined }[] = [
    { mode: 'unavailable', idleTimeoutMs: undefined },
    { mode: 'hang', idleTimeoutMs: 300 },
  ]
  it.each(cases)('falls back to the cached private release when gh is $mode', async ({ mode, idleTimeoutMs }) => {
    const gh = await createFakeGh(await seedDirs.create('fake-gh'), {
      [PRIVATE]: {
        latest: 'v9',
        tags: { v9: fixture },
      },
    })
    server.statuses.set(`/repos/${PRIVATE}`, 404)
    const { cacheDir } = await setup({
      repo: PRIVATE,
      env: gh.env(),
    })
    await createGithubRelease(PRIVATE, { params: PARAMS }, {
      apiBaseUrl: server.url,
      cacheDir,
      env: gh.env(),
    }).resolve(context())
    const unhealthy = createGithubRelease(PRIVATE, { params: PARAMS }, {
      apiBaseUrl: server.url,
      cacheDir,
      env: gh.env(mode),
      ...(idleTimeoutMs === undefined
        ? {}
        : { idleTimeoutMs }),
    })
    const warnings: string[] = []
    expect(await unhealthy.resolve(context(warnings))).toMatchObject({ version: 'v9', fromCache: true })
    expect(warnings).toEqual(['seed source unreachable, using cached v9'])
  })
})

describe('checkLatest', () => {
  it('claims the daily attempt before fetching, so concurrent checks send one request', async () => {
    const { definition } = await setup()
    const checkLatest = definition.checkLatest
    if (checkLatest === undefined)
      throw new Error('expected checkLatest')
    const check = () => checkLatest({
      cachedOnly: false,
      maxAgeMs: 24 * 60 * 60 * 1000,
      now: Date.now,
      signal: new AbortController().signal,
      logger: silentLogger,
    })
    await Promise.all([
      check(),
      check(),
      check(),
    ])
    expect(apiRequests()).toEqual([`/repos/${REPO}/releases/latest`])
  })
})

describe('download budget', () => {
  it('refuses a release larger than the cache limit before downloading its files', async () => {
    const cacheDir = join(await seedDirs.create('gh-budget'), 'cache')
    const definition = createGithubRelease(REPO, { params: PARAMS, version: 'v1' }, {
      apiBaseUrl: server.url,
      cacheDir,
      env: {
        PATH: '',
        SIDEGRES_SEED_CACHE_MAX: String(Buffer.byteLength(fixture['manifest.json'] ?? '') + 10),
      },
    })
    const error = await rejection(definition.resolve(context()))
    expect(error).toMatchObject({
      code: 'SEED_FAILED',
      details: { phase: 'download' },
    })
    expect(error.message).toContain('SIDEGRES_SEED_CACHE_MAX')
    expect(downloads()).toEqual(['v1/manifest.json'])
  })

  it('refuses a cached release larger than a lowered cache limit', async () => {
    const cacheDir = join(await seedDirs.create('gh-budget-hit'), 'cache')
    await createGithubRelease(REPO, { params: PARAMS, version: 'v1' }, {
      apiBaseUrl: server.url,
      cacheDir,
      env: { PATH: '' },
    }).resolve(context())
    const lowered = createGithubRelease(REPO, { params: PARAMS, version: 'v1' }, {
      apiBaseUrl: server.url,
      cacheDir,
      env: { PATH: '', SIDEGRES_SEED_CACHE_MAX: '10' },
    })
    const error = await rejection(lowered.resolve(context()))
    expect(error).toMatchObject({
      code: 'SEED_FAILED',
      details: { phase: 'download', tag: 'v1', limitBytes: 10 },
    })
    expect(error.message).toContain('SIDEGRES_SEED_CACHE_MAX')
  })

  it('refuses an adopted unindexed release larger than the cache limit', async () => {
    const cacheDir = join(await seedDirs.create('gh-budget-adopt'), 'cache')
    const first = await createGithubRelease(REPO, { params: PARAMS, version: 'v1' }, {
      apiBaseUrl: server.url,
      cacheDir,
      env: { PATH: '' },
    }).resolve(context())
    await writeFile(join(first.dir, 'extra.bin'), 'x'.repeat(100_000))
    const index = z.looseObject({
      entries: z.array(z.unknown()),
    }).parse(JSON.parse(await readFile(join(cacheDir, 'index.json'), 'utf8')))
    await writeFile(join(cacheDir, 'index.json'), JSON.stringify({ ...index, entries: [] }))
    const limit = 50_000
    const error = await rejection(createGithubRelease(REPO, { params: PARAMS, version: 'v1' }, {
      apiBaseUrl: server.url,
      cacheDir,
      env: {
        PATH: '',
        SIDEGRES_SEED_CACHE_MAX: String(limit),
      },
    }).resolve(context()))
    expect(error).toMatchObject({
      code: 'SEED_FAILED',
      details: { phase: 'download', tag: 'v1', limitBytes: limit },
    })
  })

  it('offline: skips a cached release over a lowered limit and uses an older one that fits', async () => {
    const { definition, cache, cacheDir } = await setup()
    await definition.resolve(context([], 'v1'))
    await definition.resolve(context([], 'vbig'))
    await cache.writeLatest(SOURCE_ID, 'vbig')
    const entries = await cache.entries(SOURCE_ID)
    const small = entries.find(entry => entry.version === 'v1')?.bytes ?? 0
    const big = entries.find(entry => entry.version === 'vbig')?.bytes ?? 0
    expect(big).toBeGreaterThan(small)
    const lowered = (limit: number) => createGithubRelease(REPO, { params: PARAMS }, {
      apiBaseUrl: server.url,
      cacheDir,
      env: {
        PATH: '',
        SIDEGRES_SEED_CACHE_MAX: String(limit),
      },
    })
    server.statuses.set('/', 503)
    const warnings: string[] = []
    expect(await lowered(small).resolve(context(warnings))).toMatchObject({ version: 'v1', fromCache: true })
    expect(warnings).toEqual(['seed source unreachable, using cached v1'])
    const error = await rejection(lowered(small - 1).resolve(context()))
    expect(error).toMatchObject({
      code: 'SEED_FAILED',
      details: { phase: 'download', limitBytes: small - 1 },
    })
  })
})

describe.skipIf(process.platform === 'win32')('logged-out gh', () => {
  it('falls back to the cache with a gh auth login hint', async () => {
    const gh = await createFakeGh(await seedDirs.create('fake-gh'), {
      [PRIVATE]: {
        latest: 'v9',
        tags: { v9: fixture },
      },
    })
    server.statuses.set(`/repos/${PRIVATE}`, 404)
    const { cacheDir } = await setup({
      repo: PRIVATE,
      env: gh.env(),
    })
    await createGithubRelease(PRIVATE, { params: PARAMS }, {
      apiBaseUrl: server.url,
      cacheDir,
      env: gh.env(),
    }).resolve(context())
    const loggedOut = createGithubRelease(PRIVATE, { params: PARAMS }, {
      apiBaseUrl: server.url,
      cacheDir,
      env: gh.env('auth'),
    })
    const warnings: string[] = []
    expect(await loggedOut.resolve(context(warnings))).toMatchObject({ version: 'v9', fromCache: true })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('seed source unreachable, using cached v9')
    expect(warnings[0]).toContain('gh auth login')
  })
})

describe('idle timeout', () => {
  async function stalledSetup() {
    const cacheDir = join(await seedDirs.create('gh-idle'), 'cache')
    return {
      cacheDir,
      definition: createGithubRelease(REPO, { params: PARAMS }, {
        apiBaseUrl: server.url,
        cacheDir,
        env: { PATH: '' },
        idleTimeoutMs: 200,
      }),
    }
  }

  it('a silent API is offline: SEED_SOURCE_UNAVAILABLE without a cache, the cached release with one', async () => {
    const { cacheDir, definition } = await stalledSetup()
    server.silent.add(`/repos/${REPO}/releases/latest`)
    const error = await rejection(definition.resolve(context()))
    expect(error).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      details: { offline: true },
    })
    expect(error.message).toContain('no data from GitHub')

    server.silent.clear()
    await definition.resolve(context())
    server.silent.add(`/repos/${REPO}/releases/latest`)
    const warnings: string[] = []
    const cached = createGithubRelease(REPO, { params: PARAMS }, {
      apiBaseUrl: server.url,
      cacheDir,
      env: { PATH: '' },
      idleTimeoutMs: 200,
    })
    expect(await cached.resolve(context(warnings))).toMatchObject({ fromCache: true })
    expect(warnings).toEqual([
      expect.stringContaining('seed source unreachable, using cached'),
    ])
  })

  it('a caller abort during a silent request is ABORTED, not offline', async () => {
    const { definition } = await stalledSetup()
    server.silent.add(`/repos/${REPO}/releases/latest`)
    const controller = new AbortController()
    const pending = definition.resolve({
      ...context(),
      signal: controller.signal,
    })
    await vi.waitFor(() => expect(apiRequests()).toHaveLength(1))
    controller.abort()
    const error = await pending.then(() => null, (thrown: unknown) => thrown)
    expect(error).toMatchObject({ name: 'AbortError' })
  })

  it('seedService.run aborted during a silent request fails with ABORTED', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const cacheDir = join(await seedDirs.create('gh-abort'), 'cache')
    const target = await harness({
      definition: seedOptions => createGithubRelease(REPO, seedOptions, {
        apiBaseUrl: server.url,
        cacheDir,
        env: { PATH: '' },
        idleTimeoutMs: 60_000,
      }),
    })
    try {
      server.silent.add(`/repos/${REPO}/releases/latest`)
      const controller = new AbortController()
      const pending = target.service.run({ signal: controller.signal })
      await vi.waitFor(() => expect(apiRequests()).toHaveLength(1))
      controller.abort()
      expect((await rejection(pending)).code).toBe('ABORTED')
    }
    finally {
      await target.close()
    }
  })

  it('a download that stops sending data is offline', async () => {
    const { definition } = await stalledSetup()
    const latest = releases[REPO]?.latest ?? ''
    server.stalled.add(`/download/${REPO}/${latest}/data.sql`)
    const error = await rejection(definition.resolve(context()))
    expect(error).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      details: { offline: true },
    })
    expect(error.message).toContain('no data from GitHub')
  })
})

describe('cache root', () => {
  it.skipIf(process.platform === 'win32')('an unsafe cache root fails before any request; the hint names SIDEGRES_SEED_CACHE_DIR only when unset', async () => {
    const parent = await seedDirs.create('gh-unsafe')
    const cacheDir = join(parent, 'cache')
    await mkdir(cacheDir, { mode: 0o777 })
    await chmod(cacheDir, 0o777)
    const explicit = createGithubRelease(REPO, { params: PARAMS }, {
      apiBaseUrl: server.url,
      cacheDir,
      env: { PATH: '' },
    })
    const error = await rejection(explicit.resolve(context()))
    expect(error).toMatchObject({
      code: 'SEED_FAILED',
      details: { phase: 'cache' },
    })
    expect(error.message).not.toContain('SIDEGRES_SEED_CACHE_DIR')
    expect(apiRequests()).toEqual([])

    const xdg = join(parent, 'xdg')
    const defaultRoot = join(xdg, 'sidegres', 'seeds')
    await mkdir(defaultRoot, { recursive: true })
    await chmod(defaultRoot, 0o777)
    const fromDefault = createGithubRelease(REPO, { params: PARAMS }, {
      apiBaseUrl: server.url,
      env: { PATH: '', XDG_CACHE_HOME: xdg },
    })
    const defaultError = await rejection(fromDefault.resolve(context()))
    expect(defaultError.message).toContain('SIDEGRES_SEED_CACHE_DIR')
    expect(apiRequests()).toEqual([])
  })
})

describe('public githubRelease', () => {
  it('ignores internal hooks passed at runtime', () => {
    const hooks: Record<string, unknown> = { apiBaseUrl: 'http://127.0.0.1:1', cacheDir: '/nonexistent' }
    // @ts-expect-error internal hooks are not part of the public options
    const definition = githubRelease(REPO, { apiBaseUrl: 'http://127.0.0.1:1' })
    expect(definition.cacheDir).toBeUndefined()
    expect(Reflect.apply(githubRelease, undefined, [REPO, hooks]).cacheDir).toBeUndefined()
  })
})

describe('seedService with githubRelease', () => {
  it('seeds latest, run({ version }) overrides, a confirmation resend resolves from the cache', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const cacheDir = join(await seedDirs.create('gh-service'), 'cache')
    const target = await harness({
      definition: seedOptions => createGithubRelease(REPO, seedOptions, {
        apiBaseUrl: server.url,
        cacheDir,
        env: { PATH: '' },
      }),
    })
    try {
      const first = await target.service.run()
      expect(first).toMatchObject({
        operation: 'seed',
        label: REPO,
        version: 'v2',
        fromCache: false,
        verify: { total: 2, failed: [] },
      })
      expect(await target.anchor()).toBe('2026-06-01')
      // Status and prune use the definition's cache directory.
      expect((await target.service.status()).cache.sources).toBe(1)
      expect((await target.service.prune()).removedEntries).toBe(0)

      const refused = await rejection(target.service.run({ version: 'v1', confirmLater: true }))
      expect(refused).toMatchObject({
        code: 'SEED_DATA_PRESENT',
        details: { version: 'v1' },
      })

      server.requests.length = 0
      const resent = await target.service.run({ confirm: true, expectVersion: 'v2' })
      expect(resent.version).toBe('v2')
      expect(server.requests).toEqual([])

      const pinned = await target.service.run({ confirm: true, version: 'v3' })
      expect(pinned.version).toBe('v3')
      expect(existsSync(join(cacheDir, seedSourceDirName(SOURCE_ID), seedVersionDirName('v3')))).toBe(true)
    }
    finally {
      await target.close()
    }
  })
})
