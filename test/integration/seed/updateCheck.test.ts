import type { Logger } from '../../../src/logger.ts'
import type { SeedDefinition } from '../../../src/seed/define.ts'
import type { FakeReleases } from '../../helpers/github/fixtures.ts'
import type { FakeGithubServer } from '../../helpers/github/server.ts'
import type { Harness } from './helpers.ts'
import { cp, readFile, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { callControl } from '../../../src/control/index.ts'
import { createServer } from '../../../src/createServer.ts'
import { controlSocketPath } from '../../../src/home/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { createGithubRelease } from '../../../src/seed/adapters/githubRelease.ts'
import { localDir } from '../../../src/seed/adapters/localDir.ts'
import { SeedCache } from '../../../src/seed/cache.ts'
import { SeedService, UPDATE_CHECK_INTERVAL_MS, updateCheckEnabled } from '../../../src/seed/SeedService.ts'
import { CONFIG_CHANGED_WARNING } from '../../../src/seedHandlers.ts'
import { FakeClock } from '../../helpers/FakeClock.ts'
import { startFakeGithub } from '../../helpers/github/server.ts'
import { harness, HEAVY_TIMEOUT_MS, seedDirs } from './helpers.ts'

const FIXTURE = join(import.meta.dirname, '../../fixtures/seed/basic')
const REPO = 'acme/app-testdata'
const OTHER = 'acme/other-testdata'
const FILES = [
  'manifest.json',
  'structure.sql',
  'data.sql',
  'refresh.sql',
  'verify.sql',
]
/** Past the 24 h window of the `latest.json` the seed itself wrote. */
const START = Date.now() + 2 * 24 * 60 * 60 * 1000

let server: FakeGithubServer
let releases: FakeReleases

beforeAll(async () => {
  const fixture: Record<string, string> = {}
  for (const name of FILES)
    fixture[name] = await readFile(join(FIXTURE, name), 'utf8')
  releases = {
    [REPO]: {
      latest: 'v1',
      tags: { v1: fixture, v2: fixture },
    },
    [OTHER]: {
      latest: 'v9',
      tags: { v9: fixture },
    },
  }
  server = await startFakeGithub(releases)
})

beforeEach(() => {
  server.requests.length = 0
  server.statuses.clear()
  const release = releases[REPO]
  if (release !== undefined)
    release.latest = 'v1'
})

afterAll(async () => {
  await server.close()
  await seedDirs.cleanup()
})

function apiRequests() {
  return server.requests.filter(request => request.path.startsWith('/repos/')).length
}

function recorder() {
  const info: string[] = []
  const debug: string[] = []
  const logger: Logger = {
    ...silentLogger,
    info: (message: string) => {
      info.push(message)
    },
    debug: (message: string) => {
      debug.push(message)
    },
  }
  return { logger, info, debug }
}

/** A home seeded with release v1 from the fake API; its own cache directory. */
async function seededV1(version?: string) {
  const cacheDir = join(await seedDirs.create('update-cache'), 'cache')
  const definition = createGithubRelease(REPO, {
    params: { 'demo.target_date': '2026-06-03' },
    ...(version === undefined
      ? {}
      : { version }),
  }, {
    apiBaseUrl: server.url,
    cacheDir,
    env: { PATH: '' },
  })
  const target = await harness({
    memory: true,
    definition: () => definition,
  })
  await target.service.run()
  server.requests.length = 0
  return { target, definition, cacheDir }
}

function checker(target: Harness, definition: SeedDefinition, env: Readonly<Record<string, string | undefined>> = {}) {
  const clock = new FakeClock()
  const { logger, info, debug } = recorder()
  const service = new SeedService({
    transfer: target.transfer,
    definition,
    logger,
    configDir: target.configDir,
    clock: () => new Date(START + clock.now()),
    env,
  })
  return { service, clock, info, debug }
}

describe('seed update check', () => {
  it('is off with CI or SIDEGRES_SEED_UPDATE_CHECK=0', () => {
    expect(updateCheckEnabled({})).toBe(true)
    expect(updateCheckEnabled({ CI: '' })).toBe(true)
    expect(updateCheckEnabled({ CI: 'true' })).toBe(false)
    expect(updateCheckEnabled({ SIDEGRES_SEED_UPDATE_CHECK: '0' })).toBe(false)
    expect(updateCheckEnabled({ SIDEGRES_SEED_UPDATE_CHECK: '1' })).toBe(true)
  })

  it('requests at most once per 24 h, stores latest.json and logs a newer release', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const { target, definition, cacheDir } = await seededV1()
    try {
      const { service, clock, info } = checker(target, definition)
      expect(await service.checkForUpdate()).toBeNull()
      expect(apiRequests()).toBe(1)
      expect(info).toEqual([])

      const release = releases[REPO]
      if (release !== undefined)
        release.latest = 'v2'
      clock.advance(UPDATE_CHECK_INTERVAL_MS - 1)
      expect(await service.checkForUpdate()).toBeNull()
      expect(apiRequests()).toBe(1)

      clock.advance(1)
      expect(await service.checkForUpdate()).toBe('v2')
      expect(apiRequests()).toBe(2)
      expect(info).toEqual(['seed: newer release v2 available (t then s)'])
      expect(await new SeedCache({ root: cacheDir, env: {} }).readLatest(`gh:${REPO}`)).toEqual({
        tag: 'v2',
        checkedAt: new Date(START + UPDATE_CHECK_INTERVAL_MS).toISOString(),
      })
      expect((await service.status()).newerVersion).toBe('v2')

      clock.advance(60_000)
      expect(await service.checkForUpdate()).toBe('v2')
      expect(apiRequests()).toBe(2)
    }
    finally {
      await target.close()
    }
  })

  it('offers no newer release of another source than the seeded one', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const { target } = await seededV1()
    try {
      const other = createGithubRelease(OTHER, {}, {
        apiBaseUrl: server.url,
        cacheDir: join(await seedDirs.create('update-cache'), 'cache'),
        env: { PATH: '' },
      })
      const { service, info } = checker(target, other)
      expect(await service.checkForUpdate()).toBeNull()
      expect(apiRequests()).toBe(1)
      expect(info).toEqual([])
      expect((await service.status()).newerVersion).toBeNull()
      expect((await service.summary()).newerVersion).toBeNull()
    }
    finally {
      await target.close()
    }
  })

  it('logs nothing for a pinned version but still records the newer release', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const { target, definition } = await seededV1('v1')
    try {
      const release = releases[REPO]
      if (release !== undefined)
        release.latest = 'v2'
      const { service, info } = checker(target, definition)
      expect(await service.checkForUpdate()).toBe('v2')
      expect(apiRequests()).toBe(1)
      expect(info).toEqual([])
      expect((await service.status()).newerVersion).toBe('v2')
    }
    finally {
      await target.close()
    }
  })

  it.each([
    {
      name: 'CI',
      env: { CI: '1' },
    },
    {
      name: 'SIDEGRES_SEED_UPDATE_CHECK=0',
      env: { SIDEGRES_SEED_UPDATE_CHECK: '0' },
    },
  ])('sends no request with $name', { timeout: HEAVY_TIMEOUT_MS }, async ({ env }) => {
    const { target, definition } = await seededV1()
    try {
      const { service } = checker(target, definition, env)
      expect(await service.checkForUpdate()).toBeNull()
      expect(apiRequests()).toBe(0)
    }
    finally {
      await target.close()
    }
  })

  it('debug-logs failures and aborted checks only', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const { target, definition } = await seededV1()
    try {
      const { service, clock, info, debug } = checker(target, definition)
      server.statuses.set('/repos/', 500)
      expect(await service.checkForUpdate()).toBeNull()
      expect(debug).toEqual([
        expect.stringContaining('seed: update check failed'),
      ])
      server.statuses.clear()
      server.requests.length = 0
      clock.advance(UPDATE_CHECK_INTERVAL_MS)
      const controller = new AbortController()
      controller.abort()
      expect(await service.checkForUpdate({ signal: controller.signal })).toBeNull()
      expect(apiRequests()).toBe(0)
      expect(debug).toHaveLength(2)
      expect(info).toEqual([])
    }
    finally {
      await target.close()
    }
  })

  it('throttles failed checks too: one attempt per 24 h during an outage', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const { target, definition } = await seededV1()
    try {
      const { service, clock } = checker(target, definition)
      server.statuses.set('/repos/', 500)
      expect(await service.checkForUpdate()).toBeNull()
      expect(apiRequests()).toBe(1)
      clock.advance(UPDATE_CHECK_INTERVAL_MS - 1)
      expect(await service.checkForUpdate()).toBeNull()
      expect(apiRequests()).toBe(1)
      server.statuses.clear()
      const release = releases[REPO]
      if (release !== undefined)
        release.latest = 'v2'
      clock.advance(1)
      expect(await service.checkForUpdate()).toBe('v2')
      expect(apiRequests()).toBe(2)
    }
    finally {
      await target.close()
    }
  })

  it('does nothing for a seed without releases', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({ memory: true })
    try {
      await target.service.run()
      expect(await target.service.checkForUpdate()).toBeNull()
      expect((await target.service.status()).newerVersion).toBeNull()
    }
    finally {
      await target.close()
    }
  })
})

describe('config changed since start', () => {
  it('warns on seed.* control calls and in status once the config file changes', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const root = await seedDirs.create('config-changed')
    await cp(FIXTURE, join(root, 'testdata'), { recursive: true })
    const configFile = join(root, 'sidegres.config.mjs')
    await writeFile(configFile, 'export default {}\n')
    const running = await createServer({
      configMtimeMs: (await stat(configFile)).mtimeMs,
      dataDir: 'memory://',
      port: 0,
      hosts: ['127.0.0.1'],
      configDir: root,
      configFile,
      seed: localDir('./testdata'),
      seedAuto: false,
    })
    try {
      const socket = controlSocketPath(running.homeDir)
      async function warnings() {
        const logs: string[] = []
        await callControl(socket, 'seed.verify', {}, {
          onLog: log => logs.push(`${log.level}: ${log.message}`),
        }).catch(() => {})
        return logs
      }
      expect(await warnings()).toEqual([])
      expect((await running.seed.status()).configChangedSinceStart).toBe(false)
      const later = new Date(Date.now() + 60_000)
      await utimes(configFile, later, later)
      expect(await warnings()).toEqual([`warn: ${CONFIG_CHANGED_WARNING}`])
      expect((await running.seed.status()).configChangedSinceStart).toBe(true)
    }
    finally {
      await running.close()
    }
  })

  it('compares against the mtime recorded at load, so edits during startup count', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const root = await seedDirs.create('config-changed-early')
    await cp(FIXTURE, join(root, 'testdata'), { recursive: true })
    const configFile = join(root, 'sidegres.config.mjs')
    await writeFile(configFile, 'export default {}\n')
    const running = await createServer({
      dataDir: 'memory://',
      port: 0,
      hosts: ['127.0.0.1'],
      configDir: root,
      configFile,
      configMtimeMs: (await stat(configFile)).mtimeMs - 1000,
      seed: localDir('./testdata'),
      seedAuto: false,
    })
    try {
      expect((await running.seed.status()).configChangedSinceStart).toBe(true)
    }
    finally {
      await running.close()
    }
  })
})
