import type { ParamsSchema, ResolveContext, SeedContext, SeedDefinition, SeedImportOptions } from '../../../src/index.ts'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { z } from 'zod'
import { SidegresError } from '../../../src/errors.ts'
import { defineSeed, isSeedDefinition } from '../../../src/index.ts'
import { silentLogger } from '../../../src/logger.ts'

async function resolve() {
  return { dir: 'dist', version: '1.0.0' }
}

async function apply() {}

function resolveContext(): ResolveContext {
  return {
    offline: false,
    signal: new AbortController().signal,
    progress: () => {},
    logger: silentLogger,
    configDir: '/project',
  }
}

function captureError(run: () => unknown): SidegresError {
  try {
    run()
  }
  catch (error) {
    if (error instanceof SidegresError)
      return error
    throw error
  }
  throw new Error('expected an error')
}

describe('defineSeed', () => {
  it('returns a frozen branded definition with defaults', () => {
    const definition = defineSeed({ label: 'acme/app-testdata', resolve, apply })
    expect(Object.isFrozen(definition)).toBe(true)
    expect(definition.kind).toBe('sidegres.seed')
    expect(definition.contract).toBe(1)
    expect(definition.sourceId).toBe('custom:acme/app-testdata')
    expect(definition.auto).toBe('refresh')
    expect(definition.apply).toBe(apply)
    expect(definition.refresh).toBeUndefined()
  })

  it('uses id as sourceId and keeps options and hooks by reference', () => {
    const params = z.object({
      'demo.count': z.coerce.number(),
    })
    async function refresh() {}
    async function after() {}
    const definition = defineSeed({
      label: 'demo',
      id: 'demo-seed',
      params,
      paramValues: { 'demo.count': 3 },
      refreshOn: ['demo.count'],
      auto: 'if-empty',
      after,
      verifyOnSeed: false,
      afterTimeoutMs: 5000,
      resolve,
      apply,
      refresh,
    })
    expect(definition.sourceId).toBe('demo-seed')
    expect(definition.params).toBe(params)
    expect(definition.paramValues).toEqual({ 'demo.count': 3 })
    expect(definition.refreshOn).toEqual(['demo.count'])
    expect(definition.auto).toBe('if-empty')
    expect(definition.after).toBe(after)
    expect(definition.verifyOnSeed).toBe(false)
    expect(definition.afterTimeoutMs).toBe(5000)
    expect(definition.refresh).toBe(refresh)
    expect(Object.isFrozen(params)).toBe(false)
  })

  it('accepts auto false and string array after', () => {
    const definition = defineSeed({
      label: 'demo',
      auto: false,
      after: ['pnpm', 'migrate'],
      resolve,
      apply,
    })
    expect(definition.auto).toBe(false)
    expect(definition.after).toEqual(['pnpm', 'migrate'])
  })

  it('accepts empty arguments after the executable, not an empty executable', () => {
    expect(defineSeed({
      label: 'demo',
      after: ['node', 'migrate.js', '--tag', ''],
      resolve,
      apply,
    }).after).toEqual(['node', 'migrate.js', '--tag', ''])
    expect(() => defineSeed({
      label: 'demo',
      after: ['', 'migrate'],
      resolve,
      apply,
    })).toThrow(SidegresError)
    expect(() => defineSeed({
      label: 'demo',
      after: [],
      resolve,
      apply,
    })).toThrow(SidegresError)
  })

  it('wraps resolve into a ResolvedSeed with an absolute dir', async () => {
    const definition = defineSeed({ label: 'demo', resolve, apply })
    await expect(definition.resolve(resolveContext())).resolves.toEqual({
      dir: '/project/dist',
      version: '1.0.0',
      manifestSha256: null,
      fromCache: false,
    })
  })

  it('rejects a resolve result without dir', async () => {
    const definition = defineSeed({
      label: 'demo',
      resolve: async () => ({ dir: '', version: '1' }),
      apply,
    })
    await expect(definition.resolve(resolveContext())).rejects.toMatchObject({ code: 'SEED_FAILED' })
  })

  it.each([
    [
      'label',
      { label: '', resolve, apply },
    ],
    [
      'resolve',
      { label: 'demo', resolve: 'nope', apply },
    ],
    [
      'apply',
      { label: 'demo', resolve, apply: 1 },
    ],
    [
      'auto',
      {
        label: 'demo',
        resolve,
        apply,
        auto: 'always',
      },
    ],
    [
      'refresh',
      {
        label: 'demo',
        resolve,
        apply,
        refresh: true,
      },
    ],
    [
      'params',
      {
        label: 'demo',
        resolve,
        apply,
        params: {
          validate: () => true,
        },
      },
    ],
  ])('rejects an invalid %s', (field, input) => {
    // @ts-expect-error invalid input on purpose
    const error = captureError(() => defineSeed(input))
    expect(error.code).toBe('CONFIG_INVALID')
    expect(error.message).toContain(`  ${field}:`)
    expect(error.details).toMatchObject({
      issues: [
        expect.objectContaining({ key: field }),
      ],
    })
  })

  it('rejects an afterTimeoutMs above the timer limit', () => {
    const error = captureError(() => defineSeed({
      label: 'demo',
      resolve,
      apply,
      afterTimeoutMs: 2_147_483_648,
    }))
    expect(error.code).toBe('CONFIG_INVALID')
    expect(error.message).toContain('  afterTimeoutMs:')
    expect(() => defineSeed({
      label: 'demo',
      resolve,
      apply,
      afterTimeoutMs: 2_147_483_647,
    })).not.toThrow()
  })
})

describe('isSeedDefinition', () => {
  it('checks the brand, the names, the options and the hooks', () => {
    const foreign = {
      kind: 'sidegres.seed',
      contract: 1,
      label: 'demo',
      sourceId: 'custom:demo',
      auto: false,
      resolve,
      apply,
    }
    expect(isSeedDefinition(defineSeed({ label: 'demo', resolve, apply }))).toBe(true)
    expect(isSeedDefinition(foreign)).toBe(true)
    expect(isSeedDefinition({
      ...foreign,
      refresh: async () => {},
    })).toBe(true)
    expect(isSeedDefinition({ kind: 'sidegres.seed', contract: 1 })).toBe(false)
    expect(isSeedDefinition({ ...foreign, apply: undefined })).toBe(false)
    expect(isSeedDefinition({ ...foreign, resolve: 'resolve' })).toBe(false)
    expect(isSeedDefinition({ ...foreign, label: 1 })).toBe(false)
    expect(isSeedDefinition({ ...foreign, sourceId: undefined })).toBe(false)
    expect(isSeedDefinition({ ...foreign, verify: true })).toBe(false)
    expect(isSeedDefinition({ ...foreign, auto: undefined })).toBe(false)
    expect(isSeedDefinition({ ...foreign, verifyOnSeed: 'yes' })).toBe(false)
    expect(isSeedDefinition({ ...foreign, paramValues: [] })).toBe(false)
    expect(isSeedDefinition({ kind: 'sidegres.seed', contract: 2 })).toBe(false)
    expect(isSeedDefinition({ kind: 'other', contract: 1 })).toBe(false)
    expect(isSeedDefinition(null)).toBe(false)
    expect(isSeedDefinition('sidegres.seed')).toBe(false)
  })
})

describe('types', () => {
  it('infers params from a zod schema', () => {
    const params = z.object({
      'demo.count': z.coerce.number(),
      'demo.name': z.string().optional(),
    })
    expectTypeOf(params).toExtend<ParamsSchema>()
    defineSeed({
      label: 'demo',
      params,
      paramValues: { 'demo.count': '3' },
      refreshOn: ['demo.count'],
      resolve,
      apply: async (ctx) => {
        expectTypeOf(ctx.params).toEqualTypeOf<{ 'demo.count': number, 'demo.name'?: string | undefined }>()
      },
    })
    defineSeed({
      label: 'demo',
      params,
      // @ts-expect-error unknown refresh key
      refreshOn: ['demo.other'],
      resolve,
      apply,
    })
  })

  it('accepts a hand-written Standard Schema', () => {
    const params: ParamsSchema<{ size: string }, { size: number }> = {
      '~standard': {
        version: 1,
        validate: value => ({ value }),
      },
    }
    defineSeed({
      label: 'demo',
      params,
      paramValues: { size: '1' },
      resolve,
      apply: async (ctx) => {
        expectTypeOf(ctx.params).toEqualTypeOf<{ size: number }>()
      },
      verify: async () => [
        { id: 'a', title: 'A', ok: true },
      ],
    })
  })

  it('returns a SeedDefinition', () => {
    expectTypeOf(defineSeed).returns.toEqualTypeOf<SeedDefinition>()
    expectTypeOf<SeedContext<{ a: number }>['params']>().toEqualTypeOf<{ a: number }>()
  })
})

describe('seedImportOptions', () => {
  it('has no readOnly: an import always writes', () => {
    expectTypeOf<SeedImportOptions>().not.toHaveProperty('readOnly')
    expectTypeOf<SeedImportOptions>().toHaveProperty('settings')
  })
})
