import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { afterAll, describe, expect, it } from 'vitest'
import { isVerifySchemaError } from '../../../src/cli/tui/actions/verify.ts'
import { seedFilesDir, seedStateFile } from '../../../src/home/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { localDir } from '../../../src/seed/adapters/localDir.ts'
import { SeedService } from '../../../src/seed/SeedService.ts'
import { readSeedState } from '../../../src/seed/state.ts'
import { editManifest, harness, HEAVY_TIMEOUT_MS, rejection, seedDirs } from './helpers.ts'

afterAll(() => seedDirs.cleanup())

describe('seedService.refresh / verify', () => {
  it('fails before the first seed', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      expect((await rejection(target.service.refresh())).code).toBe('SEED_NOT_SEEDED')
      expect((await rejection(target.service.verify())).code).toBe('SEED_NOT_SEEDED')
    }
    finally {
      await target.close()
    }
  })

  it('refreshes from the home copy without the source and keeps the override', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      await target.service.run()
      await rm(target.seedDir, { recursive: true })
      const result = await target.service.refresh({
        params: { 'demo.target_date': '2026-06-10' },
      })
      expect(result).toMatchObject({
        operation: 'seed.refresh',
        tableCount: 2,
        rowCount: 4,
        version: 'v2026.01.05-test',
      })
      expect(await target.anchor()).toBe('2026-06-08')
      const state = await readSeedState(target.homeDir, silentLogger)
      expect(state).toMatchObject({
        params: { 'demo.target_date': '2026-06-10' },
        configParams: { 'demo.target_date': '2026-06-03' },
        overrides: { 'demo.target_date': '2026-06-10' },
      })
      expect(state?.refreshedAt).not.toBeNull()
      const status = await target.service.status()
      expect(status.stale).toBe(false)
      expect(status.paramsChanged).toEqual({ refresh: [], full: [] })
      expect(await target.service.verify()).toEqual({ total: 2, failed: [] })
    }
    finally {
      await target.close()
    }
  })

  it('maps a verify SQL error on migrated data to SEED_FAILED phase verify', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      await target.service.run()
      // A migration applied after the seed renamed what verify reads.
      await target.exec('ALTER TABLE demo.meta RENAME COLUMN value TO val')
      const error = await rejection(target.service.verify())
      expect(error.code).toBe('SEED_FAILED')
      expect(error.details).toEqual({ phase: 'verify' })
      expect(error.message).toContain('"value" does not exist')
      expect(isVerifySchemaError(error)).toBe(true)
    }
    finally {
      await target.close()
    }
  })

  it('rejects non-refresh and unknown params', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      prepare: seedDir => editManifest(seedDir, (manifest) => {
        manifest.sidegres.params = {
          'demo.target_date': { type: 'date', refresh: true },
          'demo.label': { type: 'string' },
        }
      }),
    })
    try {
      await target.service.run()
      const nonRefresh = await rejection(target.service.refresh({
        params: { 'demo.label': 'x' },
      }))
      expect(nonRefresh.code).toBe('SEED_PARAM_INVALID')
      expect(nonRefresh.message).toContain('run sidegres seed')
      const unknown = await rejection(target.service.refresh({
        params: { 'demo.nope': 'x' },
      }))
      expect(unknown.code).toBe('SEED_PARAM_INVALID')
      expect(unknown.message).toContain('known: demo.target_date, demo.label')

      expect(await target.service.checkRefreshParams({ 'demo.target_date': '2026-07-01' })).toEqual([])
      expect(await target.service.checkRefreshParams({ 'demo.target_date': null })).toEqual([])
      expect(await target.service.checkRefreshParams({ 'demo.label': 'x' })).toEqual([
        { path: 'demo.label', message: 'not a refresh param' },
      ])
      expect(await target.service.checkRefreshParams({ 'demo.nope': 'x' })).toEqual([
        { path: 'demo.nope', message: 'unknown param' },
      ])
    }
    finally {
      await target.close()
    }
  })

  it('refuses a supplied non-refresh manifest param even with its unchanged value', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      prepare: seedDir => editManifest(seedDir, (manifest) => {
        manifest.sidegres.params = {
          'demo.target_date': { type: 'date', refresh: true },
          'demo.label': { type: 'string', default: 'initial' },
        }
      }),
    })
    try {
      await target.service.run()
      expect(await target.service.checkRefreshParams({ 'demo.label': 'initial' })).toEqual([
        { path: 'demo.label', message: 'not a refresh param' },
      ])
      const error = await rejection(target.service.refresh({
        params: { 'demo.label': 'initial' },
      }))
      expect(error.code).toBe('SEED_PARAM_INVALID')
      expect((await readSeedState(target.homeDir, silentLogger))?.overrides).toEqual({})
      const invalid = await target.service.checkRefreshParams({ 'demo.target_date': 'soon' })
      expect(invalid).toEqual([
        {
          path: 'demo.target_date',
          message: expect.any(String),
        },
      ])
    }
    finally {
      await target.close()
    }
  })

  it('seeds again with the values a refresh would use: keepFullParams keeps a pending non-refresh change out', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const config: Record<string, unknown> = { 'demo.target_date': '2026-06-03', 'demo.label': 'initial' }
    const target = await harness({
      // The config as read now: a later edit is pending.
      definition: () => ({
        ...localDir('./testdata'),
        get paramValues() {
          return { ...config }
        },
      }),
      prepare: seedDir => editManifest(seedDir, (manifest) => {
        manifest.sidegres.params = {
          'demo.target_date': { type: 'date', refresh: true },
          'demo.label': { type: 'string' },
        }
      }),
    })
    try {
      await target.service.run()
      config['demo.label'] = 'pending'
      const result = await target.service.run({
        confirm: true,
        params: { 'demo.target_date': '2026-06-10' },
        keepFullParams: true,
      })
      expect(result.params).toEqual({ 'demo.target_date': '2026-06-10', 'demo.label': 'initial' })
      expect((await readSeedState(target.homeDir, silentLogger))?.configParams).toEqual({ 'demo.target_date': '2026-06-03', 'demo.label': 'initial' })
      expect((await target.service.run({ confirm: true })).params).toMatchObject({ 'demo.label': 'pending' })
    }
    finally {
      await target.close()
    }
  })

  it('drops stored overrides the seed no longer knows, with a hint', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      await target.service.run()
      const file = seedStateFile(target.homeDir)
      const state: unknown = JSON.parse(await readFile(file, 'utf8'))
      await writeFile(file, JSON.stringify({
        ...(typeof state === 'object'
          ? state
          : {}),
        overrides: { 'demo.removed': 'x' },
      }))
      await target.service.refresh()
      expect(target.logs.some(line => line.includes('dropping the override for demo.removed'))).toBe(true)
      expect((await readSeedState(target.homeDir, silentLogger))?.overrides).toEqual({})
    }
    finally {
      await target.close()
    }
  })

  it('reports SEED_FAILED phase refresh and leaves the data unchanged', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      await target.service.run()
      await writeFile(join(seedFilesDir(target.homeDir), 'refresh.sql'), `UPDATE demo.meta SET value = 'broken'; SELECT 1/0;`)
      const error = await rejection(target.service.refresh({
        params: { 'demo.target_date': '2026-06-10' },
      }))
      expect(error.code).toBe('SEED_FAILED')
      expect(error.details).toMatchObject({ phase: 'refresh' })
      expect(await target.anchor()).toBe('2026-06-01')
      expect((await readSeedState(target.homeDir, silentLogger))?.refreshedAt).toBeNull()
    }
    finally {
      await target.close()
    }
  })

  it('fails with SEED_NO_REFRESH / SEED_NO_VERIFY when the manifest has none', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      prepare: seedDir => editManifest(seedDir, (manifest) => {
        delete manifest.sidegres.refresh
        delete manifest.sidegres.verify
      }),
    })
    try {
      const result = await target.service.run()
      expect(result.verify).toBeNull()
      expect((await rejection(target.service.refresh())).code).toBe('SEED_NO_REFRESH')
      expect((await rejection(target.service.verify())).code).toBe('SEED_NO_VERIFY')
    }
    finally {
      await target.close()
    }
  })

  it('reports stale and refresh param changes after a config change', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      await target.service.run()
      const service = new SeedService({
        transfer: target.transfer,
        definition: localDir('./testdata', {
          params: { 'demo.target_date': '2026-06-17' },
        }),
        logger: silentLogger,
        configDir: target.configDir,
      })
      const status = await service.status()
      expect(status.paramsChanged).toEqual({
        refresh: ['demo.target_date'],
        full: [],
      })
      expect(status.stale).toBe(true)
    }
    finally {
      await target.close()
    }
  })
})
