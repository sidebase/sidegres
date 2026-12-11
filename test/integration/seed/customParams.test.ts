import type { DefineSeedInput, ParamsSchema } from '../../../src/seed/define.ts'
import type { Harness } from './helpers.ts'
import { afterAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import * as z3 from 'zod/v3'
import { silentLogger } from '../../../src/logger.ts'
import { defineSeed } from '../../../src/seed/define.ts'
import { SeedService } from '../../../src/seed/SeedService.ts'
import { readSeedState } from '../../../src/seed/state.ts'
import { harness, HEAVY_TIMEOUT_MS, rejection, seedDirs } from './helpers.ts'

afterAll(() => seedDirs.cleanup())

type CustomOptions<P extends ParamsSchema> = Pick<DefineSeedInput<P>, 'params' | 'paramValues' | 'refreshOn'> & {
  seen?: unknown[]
  verified?: unknown[]
}

function service<P extends ParamsSchema>(target: Harness, options: CustomOptions<P>) {
  const { seen, verified, ...params } = options
  const definition = defineSeed({
    label: 'acme/app-testdata',
    ...params,
    resolve: async () => ({ dir: '.', version: 'v1' }),
    apply: async (ctx) => {
      await ctx.db.exec('CREATE TABLE IF NOT EXISTS demo_items (id int)')
    },
    refresh: async () => {},
    isStale: async (ctx) => {
      seen?.push(structuredClone(ctx.params))
      return false
    },
    verify: async (ctx) => {
      verified?.push(structuredClone(ctx.params))
      return []
    },
  })
  return new SeedService({
    transfer: target.transfer,
    definition,
    logger: silentLogger,
    configDir: target.configDir,
    confirm: async () => true,
  })
}

async function withTarget(fn: (target: Harness) => Promise<void>) {
  const target = await harness({
    definition: () => null,
  })
  try {
    await fn(target)
  }
  finally {
    await target.close()
  }
}

describe('seedService custom seed params', () => {
  it('renamed keys are unsupported: refresh compares the input keys with refreshOn', { timeout: HEAVY_TIMEOUT_MS }, () => withTarget(async (target) => {
    const params = z.object({
      days: z.string().optional(),
    }).transform(value => ({
      'demo.window': value.days ?? 'none',
    }))
    const seed = service(target, {
      params,
      refreshOn: ['demo.window'],
    })
    try {
      await seed.run({ verify: false })
      expect(await seed.checkRefreshParams({ days: '7' })).toEqual([
        { path: 'days', message: 'not a refresh param' },
      ])
    }
    finally {
      await seed.close()
    }
  }))

  it('value transforms that keep the key names work with refresh', { timeout: HEAVY_TIMEOUT_MS }, () => withTarget(async (target) => {
    const params = z.object({
      'demo.days': z.coerce.number().default(1),
      'demo.mode': z.string().default('a'),
    })
    const seed = service(target, {
      params,
      refreshOn: ['demo.days'],
    })
    try {
      await seed.run({ verify: false })
      await seed.refresh({
        params: { 'demo.days': '7' },
      })
      expect((await readSeedState(target.homeDir, silentLogger))?.params).toEqual({ 'demo.days': 7, 'demo.mode': 'a' })
      expect(await seed.checkRefreshParams({ 'demo.mode': 'a' })).toEqual([
        { path: 'demo.mode', message: 'not a refresh param' },
      ])
    }
    finally {
      await seed.close()
    }
  }))

  it('verify gets the applied params, not pending config changes', { timeout: HEAVY_TIMEOUT_MS }, () => withTarget(async (target) => {
    const params = z.object({
      'demo.size': z.string().default('small'),
    })
    const first = service(target, {
      params,
      paramValues: { 'demo.size': 'small' },
    })
    await first.run({ verify: false })
    await first.close()

    const verified: unknown[] = []
    const changed = service(target, {
      params,
      paramValues: { 'demo.size': 'large' },
      verified,
    })
    try {
      await changed.verify()
      expect(verified).toEqual([
        { 'demo.size': 'small' },
      ])
    }
    finally {
      await changed.close()
    }
  }))

  it('the stale hook gets the params a refresh would apply', { timeout: HEAVY_TIMEOUT_MS }, () => withTarget(async (target) => {
    const schema = (sizeDefault: string) => z.object({
      'demo.day': z.string().optional(),
      'demo.size': z.string().default(sizeDefault),
    })
    const first = service(target, {
      params: schema('small'),
      paramValues: { 'demo.day': '2026-06-01' },
      refreshOn: ['demo.day'],
    })
    await first.run()
    await first.close()

    const changedConfig: unknown[] = []
    const second = service(target, {
      params: schema('small'),
      paramValues: { 'demo.day': '2026-06-02', 'demo.size': 'large' },
      refreshOn: ['demo.day'],
      seen: changedConfig,
    })
    await second.status()
    await second.close()
    expect(changedConfig).toEqual([
      { 'demo.day': '2026-06-02', 'demo.size': 'small' },
    ])

    const drifted: unknown[] = []
    const third = service(target, {
      params: schema('large'),
      paramValues: { 'demo.day': '2026-06-02' },
      refreshOn: ['demo.day'],
      seen: drifted,
    })
    await third.status()
    await third.close()
    expect(drifted).toEqual([
      { 'demo.day': '2026-06-01', 'demo.size': 'small' },
    ])
  }))

  it('an explicit null differs from an absent param for a custom schema', { timeout: HEAVY_TIMEOUT_MS }, () => withTarget(async (target) => {
    const params = z.object({
      'demo.mode': z.string().nullable().optional(),
    })
    const first = service(target, { params, paramValues: {} })
    await first.run({ verify: false })
    await first.close()

    const changed = service(target, {
      params,
      paramValues: { 'demo.mode': null },
    })
    try {
      expect((await changed.status()).paramsChanged).toEqual({
        refresh: [],
        full: ['demo.mode'],
      })
    }
    finally {
      await changed.close()
    }
  }))

  it('rejects a configured value for an unknown key', { timeout: HEAVY_TIMEOUT_MS }, () => withTarget(async (target) => {
    const params = z.object({
      'demo.target': z.coerce.number().default(1),
    })
    const paramValues = { 'demo.target': 2, 'demo.targte': 5 }
    const seed = service(target, { params, paramValues })
    try {
      const error = await rejection(seed.run())
      expect(error.code).toBe('SEED_PARAM_INVALID')
      expect(error.message).toContain('demo.targte')
      expect(error.message).toContain('known: demo.target')
      expect(error.message).not.toContain('known: demo.target, demo.targte')
    }
    finally {
      await seed.close()
    }
  }))

  it('accepts configured keys an open schema allows', { timeout: HEAVY_TIMEOUT_MS }, () => withTarget(async (target) => {
    const params = z.looseObject({
      'demo.target': z.coerce.number().default(1),
    })
    const paramValues = { 'demo.target': 2, 'demo.extra': 5 }
    const seed = service(target, { params, paramValues })
    try {
      const result = await seed.run()
      expect(result.params).toMatchObject({ 'demo.target': 2, 'demo.extra': 5 })
    }
    finally {
      await seed.close()
    }
  }))

  it('leaves extra configured keys to a Zod 3 schema', { timeout: HEAVY_TIMEOUT_MS }, () => withTarget(async (target) => {
    const params = z3.object({
      'demo.target': z3.coerce.number().default(1),
    }).passthrough()
    const paramValues = { 'demo.target': 2, 'demo.extra': 5 }
    const seed = service(target, { params, paramValues })
    try {
      const result = await seed.run()
      expect(result.params).toMatchObject({ 'demo.target': 2, 'demo.extra': 5 })
    }
    finally {
      await seed.close()
    }
  }))

  it('checks unknown keys against the declared keys only', { timeout: HEAVY_TIMEOUT_MS }, () => withTarget(async (target) => {
    const params = z.object({
      'demo.flag': z.preprocess(value => value === true || value === 'true', z.boolean()),
    })
    const seed = service(target, { params })
    try {
      const result = await seed.run({
        params: { 'demo.flag': 'false' },
      })
      expect(result.params).toEqual({ 'demo.flag': false })
      const unknown = await rejection(seed.run({
        confirm: true,
        params: { 'demo.nope': 'x' },
      }))
      expect(unknown.code).toBe('SEED_PARAM_INVALID')
      expect(unknown.message).toContain('known: demo.flag')
    }
    finally {
      await seed.close()
    }
  }))

  it('a schema without declared keys decides about unknown keys itself', { timeout: HEAVY_TIMEOUT_MS }, () => withTarget(async (target) => {
    const params = z.record(z.string(), z.string())
    const seed = service(target, { params })
    try {
      const result = await seed.run({
        params: { anything: 'x' },
      })
      expect(result.params).toEqual({ anything: 'x' })
    }
    finally {
      await seed.close()
    }
  }))

  it('keeps an empty string as a value; null unsets', { timeout: HEAVY_TIMEOUT_MS }, () => withTarget(async (target) => {
    const params = z.object({
      'demo.label': z.string().default('fallback'),
    })
    const seed = service(target, { params })
    try {
      expect((await seed.run({
        params: { 'demo.label': '' },
      })).params).toEqual({ 'demo.label': '' })
      expect((await seed.run({
        confirm: true,
        params: { 'demo.label': null },
      })).params).toEqual({ 'demo.label': 'fallback' })
    }
    finally {
      await seed.close()
    }
  }))
})
