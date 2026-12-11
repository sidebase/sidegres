import type { SeedStatus } from '../../../src/seed/schemas.ts'
import { existsSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { join } from 'pathe'
import { afterAll, describe, expect, it } from 'vitest'
import { readSnapshot, seedFilesDir, swapPaths } from '../../../src/home/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { localDir } from '../../../src/seed/adapters/localDir.ts'
import { DEFAULT_SEED_CACHE_MAX_BYTES } from '../../../src/seed/cache.ts'
import { SeedService } from '../../../src/seed/SeedService.ts'
import { readSeedState } from '../../../src/seed/state.ts'
import { harness, HEAVY_TIMEOUT_MS, rejection, seedDirs } from './helpers.ts'

afterAll(() => seedDirs.cleanup())

describe('seedService.run (localDir)', () => {
  it('takes the seed files before the swap: a source file removed during the build does not fail the seed', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: seedOptions => localDir('./testdata', {
        ...seedOptions,
        after: async (ctx) => {
          await rm(join(ctx.dir, 'refresh.sql'))
        },
      }),
    })
    try {
      await target.service.run()
      expect((await readdir(seedFilesDir(target.homeDir))).sort()).toEqual(['manifest.json', 'refresh.sql', 'verify.sql'])
      expect((await readdir(join(target.homeDir, 'seed'))).filter(name => name.endsWith('.staging'))).toEqual([])
      expect(await readSeedState(target.homeDir, silentLogger)).toMatchObject({
        files: { refresh: 'refresh.sql' },
      })
    }
    finally {
      await target.close()
    }
  })

  it('seeds an empty database: swap, @seed, file copies, state', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      const phases: string[] = []
      const result = await target.service.run({
        onProgress: event => phases.push(event.phase),
      })
      expect(result).toMatchObject({
        operation: 'seed',
        label: 'local:./testdata',
        version: 'v2026.01.05-test',
        tableCount: 2,
        rowCount: 4,
        after: null,
        afterDurationMs: null,
        verify: { total: 2, failed: [] },
        params: { 'demo.target_date': '2026-06-03' },
        seedSnapshot: true,
        preSeedSnapshot: false,
        fromCache: false,
      })
      expect(phases).toEqual(expect.arrayContaining([
        'resolve',
        'apply',
        'checks',
        'swap',
        'snapshot',
      ]))
      // Snapshot sub-steps collapse into the `snapshot` phase.
      for (const subStep of [
        'fingerprint',
        'checkpoint',
        'count',
        'archive',
        'write',
        'verify',
      ])
        expect(phases).not.toContain(subStep)
      expect(await target.anchor()).toBe('2026-06-01')
      expect(await readSnapshot(target.homeDir, '@seed')).toMatchObject({ origin: 'seed', tableCount: 2 })
      expect(await readSnapshot(target.homeDir, '@pre-seed')).toBeNull()
      expect((await readdir(seedFilesDir(target.homeDir))).sort()).toEqual(['manifest.json', 'refresh.sql', 'verify.sql'])
      const state = await readSeedState(target.homeDir, silentLogger)
      expect(state).toMatchObject({
        sourceId: 'dir:testdata',
        version: 'v2026.01.05-test',
        params: { 'demo.target_date': '2026-06-03' },
        configParams: { 'demo.target_date': '2026-06-03' },
        overrides: {},
        files: { refresh: 'refresh.sql', verify: 'verify.sql', manifest: 'manifest.json' },
        refreshedAt: null,
        afterDurationMs: null,
      })
      expect(state?.stale.query).toContain('anchor_date')
      expect(existsSync(swapPaths(target.dataDir).next)).toBe(false)

      const status = await target.service.status()
      expect(status).toMatchObject({
        configured: true,
        label: 'local:./testdata',
        sourceId: 'dir:testdata',
        stale: false,
        paramsChanged: { refresh: [], full: [] },
        newerVersion: null,
        configChangedSinceStart: false,
        cache: { bytes: 0, limitBytes: DEFAULT_SEED_CACHE_MAX_BYTES, sources: 0 },
        running: 'idle',
      })
      expect(status.project.snapshots.map(snapshot => snapshot.name)).toEqual(['@seed'])
      expect(status.project.filesBytes).toBeGreaterThan(0)
    }
    finally {
      await target.close()
    }
  })

  it('refuses a non-empty database without confirmation', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({ initial: `CREATE TABLE keep (id int); INSERT INTO keep VALUES (1), (2);` })
    try {
      const error = await rejection(target.service.run())
      expect(error.code).toBe('SEED_DATA_PRESENT')
      // Refused before resolving: no version yet.
      expect(error.details).toEqual({
        tableCount: 1,
        rowCount: 2,
        label: 'local:./testdata',
        memory: false,
      })
      expect((await rejection(target.service.run({ confirmLater: true }))).details).toEqual({
        tableCount: 1,
        rowCount: 2,
        label: 'local:./testdata',
        version: 'v2026.01.05-test',
        memory: false,
      })
      expect(await target.query('SELECT count(*)::int AS count FROM keep')).toEqual([
        { count: 2 },
      ])
    }
    finally {
      await target.close()
    }
  })

  it('saves @pre-seed with the data before the swap; undo restores it', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const asked: unknown[] = []
    const target = await harness({
      initial: `CREATE TABLE keep (id int); INSERT INTO keep VALUES (1), (2);`,
      confirm: async (info) => {
        asked.push(info)
        return true
      },
    })
    try {
      const result = await target.service.run()
      expect(asked).toEqual([
        {
          tableCount: 1,
          rowCount: 2,
          label: 'local:./testdata',
          version: 'v2026.01.05-test',
          memory: false,
        },
      ])
      expect(result.preSeedSnapshot).toBe(true)
      expect(await readSnapshot(target.homeDir, '@pre-seed')).toMatchObject({ origin: 'seed', tableCount: 1, rowCount: 2 })
      expect(await target.query(`SELECT count(*)::int AS count FROM pg_tables WHERE tablename = 'keep'`)).toEqual([
        { count: 0 },
      ])

      const undone = await target.service.undo()
      expect(undone).toMatchObject({
        operation: 'seed.undo',
        version: '',
        params: {},
        tableCount: 1,
        rowCount: 2,
      })
      expect(await target.query('SELECT id FROM keep ORDER BY id')).toEqual([
        { id: 1 },
        { id: 2 },
      ])
      expect(await readSeedState(target.homeDir, silentLogger)).toBeNull()
      expect(await readSnapshot(target.homeDir, '@seed')).toBeNull()
    }
    finally {
      await target.close()
    }
  })

  it('keeps manual overrides across a full seed', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      await target.service.run({
        params: { 'demo.target_date': '2026-06-10' },
      })
      expect(await target.anchor()).toBe('2026-06-08')
      await target.service.run({ confirm: true })
      expect(await target.anchor()).toBe('2026-06-08')
      expect((await readSeedState(target.homeDir, silentLogger))?.overrides).toEqual({ 'demo.target_date': '2026-06-10' })
    }
    finally {
      await target.close()
    }
  })

  it('unsets a manifest param for a null override and rejects an unknown one', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      await target.service.run({
        params: { 'demo.target_date': '2026-06-10' },
      })
      const unknown = await rejection(target.service.run({
        confirm: true,
        params: { 'demo.nope': 'x' },
      }))
      expect(unknown.code).toBe('SEED_PARAM_INVALID')
      expect(unknown.details).toEqual({
        issues: [
          { path: 'demo.nope', message: 'unknown param' },
        ],
      })
      await target.service.run({
        confirm: true,
        params: { 'demo.target_date': null },
      })
      const state = await readSeedState(target.homeDir, silentLogger)
      expect(state?.overrides).toEqual({ 'demo.target_date': null })
      expect(state?.params['demo.target_date'] ?? null).toBeNull()
    }
    finally {
      await target.close()
    }
  })

  it('rejects --tag for a source without versions and a changed expected version', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      const tagged = await rejection(target.service.run({ version: 'v2026.01.05-test' }))
      expect(tagged).toMatchObject({ code: 'USAGE', message: 'this seed has no versions; --tag needs a release source' })
      const changed = await rejection(target.service.run({ expectVersion: 'v2025.12.01-test' }))
      expect(changed).toMatchObject({
        code: 'SEED_VERSION_MISMATCH',
        message: 'local:./testdata resolved v2026.01.05-test, not the requested v2025.12.01-test',
        details: { expected: 'v2025.12.01-test', resolved: 'v2026.01.05-test' },
      })
      expect(await target.service.run({ expectVersion: 'v2026.01.05-test' })).toMatchObject({ operation: 'seed', version: 'v2026.01.05-test' })
    }
    finally {
      await target.close()
    }
  })

  it('serializes operations: a second one while running is BUSY', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      const running = target.service.run()
      expect((await rejection(target.service.verify())).code).toBe('BUSY')
      expect((await rejection(target.transfer.export({ file: `${target.root}/x.tgz` }))).code).toBe('BUSY')
      await running
    }
    finally {
      await target.close()
    }
  })

  it('reports the running operation in status', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      const seen: Record<string, Promise<SeedStatus>> = {}
      function capture(name: string) {
        return () => {
          seen[name] ??= target.service.status()
        }
      }
      await target.service.run({
        onProgress: capture('run'),
      })
      await target.service.refresh({
        onProgress: capture('refresh'),
      })
      await target.service.verify({
        onProgress: capture('verify'),
      })
      await target.service.reset({
        onProgress: capture('reset'),
      })
      expect((await seen.run)?.running).toBe('seeding')
      expect((await seen.refresh)?.running).toBe('refreshing')
      expect((await seen.verify)?.running).toBe('refreshing')
      expect((await seen.reset)?.running).toBe('seeding')
      expect((await target.service.status()).running).toBe('idle')
    }
    finally {
      await target.close()
    }
  })

  it('status skips the staleness check while another operation runs', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      await target.service.run()
      const fresh = new SeedService({
        transfer: target.transfer,
        definition: localDir('./testdata', {
          params: { 'demo.target_date': '2026-06-03' },
        }),
        logger: silentLogger,
        configDir: target.configDir,
      })
      const exporting = target.transfer.export({ file: `${target.root}/x.tgz` })
      expect((await fresh.status()).stale).toBeNull()
      await exporting
      expect((await fresh.status()).stale).toBe(false)
    }
    finally {
      await target.close()
    }
  })

  it('cleans up the staged database when aborted before the swap', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      initial: `CREATE TABLE keep (id int); INSERT INTO keep VALUES (1);`,
      confirm: async () => true,
    })
    try {
      const controller = new AbortController()
      const error = await rejection(target.service.run({
        signal: controller.signal,
        onProgress: (event) => {
          if (event.phase === 'snapshot')
            controller.abort()
        },
      }))
      expect(error.code).toBe('ABORTED')
      expect(existsSync(swapPaths(target.dataDir).work)).toBe(false)
      expect(await target.query('SELECT id FROM keep')).toEqual([
        { id: 1 },
      ])
      const result = await target.service.run()
      expect(result.tableCount).toBe(2)
    }
    finally {
      await target.close()
    }
  })

  it('throws SEED_NOT_CONFIGURED without a definition', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
    })
    try {
      const calls: (() => Promise<unknown>)[] = [
        () => target.service.run(),
        () => target.service.refresh(),
        () => target.service.reset(),
        () => target.service.undo(),
        () => target.service.verify(),
        () => target.service.status(),
      ]
      for (const call of calls)
        expect((await rejection(Promise.resolve().then(call))).code).toBe('SEED_NOT_CONFIGURED')
      await expect(target.service.prune()).resolves.toEqual({ removedBytes: 0, removedEntries: 0 })
    }
    finally {
      await target.close()
    }
  })

  it('seeds in memory mode without snapshots', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({ memory: true })
    try {
      const result = await target.service.run()
      expect(result).toMatchObject({ tableCount: 2, seedSnapshot: false })
      expect(await target.anchor()).toBe('2026-06-01')
      expect(await readSnapshot(target.homeDir, '@seed')).toBeNull()
      const reset = await target.service.reset()
      expect(reset.operation).toBe('seed.reset')
      expect(await target.anchor()).toBe('2026-06-01')
    }
    finally {
      await target.close()
    }
  })
})
