import type { ParamsSchema } from '../../../src/seed/define.ts'
import type { SeedParamSpec } from '../../../src/seed/manifest.ts'
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { SidegresError } from '../../../src/errors.ts'
import { paramsSchemaFromManifest } from '../../../src/seed/manifest.ts'
import { classifyChanges, effectiveParams, mergeOverrides, paramsHash, resolveParams, toSettings } from '../../../src/seed/params.ts'

const specs: Record<string, SeedParamSpec> = {
  'demo.target_date': { type: 'date', refresh: true },
  'demo.count': { type: 'number', default: 3 },
  'demo.enabled': { type: 'boolean' },
  'demo.name': { type: 'string' },
}
const manifest = paramsSchemaFromManifest(specs)

async function rejection(run: () => Promise<unknown>): Promise<SidegresError> {
  try {
    await run()
  }
  catch (error) {
    if (error instanceof SidegresError)
      return error
    throw error
  }
  throw new Error('expected a rejection')
}

describe('resolveParams', () => {
  it('merges config and overrides and applies defaults', async () => {
    await expect(resolveParams({
      schema: manifest.schema,
      configValues: { 'demo.target_date': '2026-06-01', 'demo.name': 'a' },
      overrides: { 'demo.name': 'b', 'demo.enabled': 'true' },
    })).resolves.toEqual({
      'demo.target_date': '2026-06-01',
      'demo.count': 3,
      'demo.name': 'b',
      'demo.enabled': true,
    })
  })

  it('rejects outputs that do not survive the JSON round trip of the seed state', async () => {
    for (const value of [
      new Date('2026-06-01'),
      new Map(),
      Number.NaN,
      {
        nested: new Date('2026-06-01'),
      },
    ]) {
      await expect(resolveParams({
        schema: z.object({
          day: z.unknown().transform(() => value),
        }),
        configValues: { day: 'x' },
      })).rejects.toMatchObject({
        code: 'SEED_PARAM_INVALID',
        details: {
          issues: [
            { path: 'day' },
          ],
        },
      })
    }
    await expect(resolveParams({
      schema: z.object({
        day: z.coerce.date().transform(day => day.toISOString()),
        list: z.array(z.number()).default([1]),
      }),
      configValues: { day: '2026-06-01' },
    })).resolves.toEqual({
      day: '2026-06-01T00:00:00.000Z',
      list: [1],
    })
  })

  it('removes a key on a null or undefined override so the default applies', async () => {
    await expect(resolveParams({
      schema: manifest.schema,
      configValues: { 'demo.count': 9, 'demo.name': 'a' },
      overrides: { 'demo.count': null },
    })).resolves.toEqual({ 'demo.count': 3, 'demo.name': 'a' })
    await expect(resolveParams({
      schema: manifest.schema,
      configValues: { 'demo.count': 9 },
      overrides: { 'demo.count': undefined },
    })).resolves.toEqual({ 'demo.count': 3 })
  })

  it('lists path and message on invalid values', async () => {
    const error = await rejection(() => resolveParams({
      schema: manifest.schema,
      configValues: { 'demo.target_date': '2026-02-30', 'demo.count': 'x' },
    }))
    expect(error.code).toBe('SEED_PARAM_INVALID')
    expect(error.message).toContain('demo.target_date: must be a valid date')
    expect(error.message).toContain('demo.count:')
    expect(error.details).toMatchObject({
      issues: expect.arrayContaining([
        expect.objectContaining({ path: 'demo.target_date' }),
      ]),
    })
  })

  it('returns merged values unchanged without schema', async () => {
    await expect(resolveParams({
      configValues: { a: 1 },
      overrides: { b: '2' },
    })).resolves.toEqual({ a: 1, b: '2' })
  })

  it('supports a custom zod schema with coercion', async () => {
    const schema = z.object({
      'demo.size': z.coerce.number().int(),
    })
    await expect(resolveParams({
      schema,
      overrides: { 'demo.size': '4' },
    })).resolves.toEqual({ 'demo.size': 4 })
  })

  it('supports an async hand-written Standard Schema', async () => {
    const schema: ParamsSchema = {
      '~standard': {
        version: 1,
        validate: async value => value !== null && typeof value === 'object' && 'ok' in value
          ? {
              value: { ok: true },
            }
          : {
              issues: [
                {
                  message: 'missing ok',
                  path: [
                    { key: 'ok' },
                  ],
                },
              ],
            },
      },
    }
    await expect(resolveParams({
      schema,
      configValues: { ok: 1 },
    })).resolves.toEqual({ ok: true })
    const error = await rejection(() => resolveParams({ schema, configValues: {} }))
    expect(error.message).toContain('ok: missing ok')
  })

  it('does not let a schema mutate the caller\'s values', async () => {
    const schema: ParamsSchema = {
      '~standard': {
        version: 1,
        validate: (value) => {
          if (value !== null && typeof value === 'object' && 'profile' in value && value.profile !== null && typeof value.profile === 'object' && 'city' in value.profile)
            value.profile.city = 'changed'
          return { value }
        },
      },
    }
    const configValues = {
      profile: { city: ' Berlin ' },
    }
    await resolveParams({ schema, configValues })
    expect(configValues.profile.city).toBe(' Berlin ')
  })

  it('rejects a schema that outputs a non-object', async () => {
    const schema: ParamsSchema = {
      '~standard': {
        version: 1,
        validate: () => ({ value: 1 }),
      },
    }
    expect((await rejection(() => resolveParams({ schema }))).code).toBe('SEED_PARAM_INVALID')
  })
})

describe('paramsHash', () => {
  it('hashes canonical JSON with sorted keys', () => {
    const expected = createHash('sha256').update('{"a":1,"b":{"c":null,"d":[2,{"e":true,"f":"x"}]}}').digest('hex')
    expect(paramsHash({
      b: {
        d: [
          2,
          { f: 'x', e: true },
        ],
        c: null,
      },
      a: 1,
    })).toBe(expected)
    expect(paramsHash({ a: 1, b: undefined })).toBe(paramsHash({ a: 1 }))
    expect(paramsHash({ k: null })).toBe(paramsHash({}))
    expect(paramsHash({ a: 1 })).not.toBe(paramsHash({ a: 2 }))
  })
})

describe('classifyChanges', () => {
  it('splits changed keys by refreshOn', () => {
    expect(classifyChanges(
      { 'demo.target_date': '2026-06-01', 'demo.count': 3, 'demo.name': 'a' },
      { 'demo.target_date': '2026-06-08', 'demo.count': 3, 'demo.enabled': true },
      ['demo.target_date'],
    )).toEqual({
      refresh: ['demo.target_date'],
      full: ['demo.enabled', 'demo.name'],
    })
  })

  it('reports nothing for equal values', () => {
    expect(classifyChanges({
      a: { x: 1, y: 2 },
    }, {
      a: { y: 2, x: 1 },
    }, [])).toEqual({ refresh: [], full: [] })
  })

  it('keeps a nested null apart from an absent nested property', () => {
    expect(classifyChanges({
      a: { x: null },
    }, { a: {} }, [])).toEqual({
      refresh: [],
      full: ['a'],
    })
    expect(paramsHash({
      a: { x: null },
    })).not.toBe(paramsHash({ a: {} }))
    expect(paramsHash({ a: null })).toBe(paramsHash({}))
  })

  it('keeps a top-level null apart from an absent key only with presence', () => {
    expect(classifyChanges({}, { a: null }, [])).toEqual({ refresh: [], full: [] })
    expect(classifyChanges({}, { a: null }, [], { presence: true })).toEqual({
      refresh: [],
      full: ['a'],
    })
    expect(classifyChanges({ a: null }, {}, ['a'], { presence: true })).toEqual({
      refresh: ['a'],
      full: [],
    })
    expect(classifyChanges({ a: null }, { a: null, b: undefined }, [], { presence: true })).toEqual({ refresh: [], full: [] })
  })
})

describe('special keys', () => {
  it('keeps an own __proto__ key in the hash and the change list', () => {
    const a = z.record(z.string(), z.unknown()).parse(JSON.parse('{"filter":{"__proto__":{"x":1}}}'))
    const b = z.record(z.string(), z.unknown()).parse(JSON.parse('{"filter":{"__proto__":{"x":2}}}'))
    expect(paramsHash(a)).not.toBe(paramsHash(b))
    expect(classifyChanges(a, b)).toEqual({
      refresh: [],
      full: ['filter'],
    })
  })
})

describe('toSettings', () => {
  it('stringifies values and drops unset ones', () => {
    expect(toSettings({
      'demo.target_date': '2026-06-01',
      'demo.count': 3,
      'demo.enabled': false,
      'demo.on': true,
      'demo.none': null,
      'demo.missing': undefined,
    })).toEqual({
      'demo.target_date': '2026-06-01',
      'demo.count': '3',
      'demo.enabled': 'false',
      'demo.on': 'true',
    })
  })
})

describe('effectiveParams', () => {
  const state = {
    configParams: { 'demo.target_date': '2026-06-01', 'demo.count': 5 },
    overrides: { 'demo.target_date': '2026-06-08', 'demo.name': 'manual' },
  }

  it('uses config values and no overrides without state', () => {
    expect(effectiveParams({
      state: null,
      configValues: { 'demo.count': 5 },
    })).toEqual({
      configValues: { 'demo.count': 5 },
      overrides: {},
    })
  })

  it('keeps overrides while their config values are unchanged', () => {
    expect(effectiveParams({
      state,
      configValues: { 'demo.target_date': '2026-06-01', 'demo.count': 7 },
    })).toEqual({
      configValues: { 'demo.target_date': '2026-06-01', 'demo.count': 7 },
      overrides: { 'demo.target_date': '2026-06-08', 'demo.name': 'manual' },
    })
  })

  it('drops an override once its config value changes', async () => {
    const effective = effectiveParams({
      state,
      configValues: { 'demo.target_date': '2026-07-06', 'demo.count': 5 },
    })
    expect(effective.overrides).toEqual({ 'demo.name': 'manual' })
    await expect(resolveParams({ schema: manifest.schema, ...effective })).resolves.toEqual({
      'demo.target_date': '2026-07-06',
      'demo.count': 5,
      'demo.name': 'manual',
    })
  })

  it('drops an override when its key is removed from config', () => {
    expect(effectiveParams({
      state,
      configValues: { 'demo.count': 5 },
    }).overrides).toEqual({ 'demo.name': 'manual' })
  })

  it('tells an explicit null config value from an absent one', () => {
    const absent = {
      configParams: {},
      overrides: { 'demo.target_date': '2026-06-08' },
    }
    const nulled = {
      configParams: { 'demo.target_date': null },
      overrides: { 'demo.target_date': '2026-06-08' },
    }
    expect(effectiveParams({
      state: absent,
      configValues: { 'demo.target_date': null },
    }).overrides).toEqual({})
    expect(effectiveParams({ state: nulled, configValues: {} }).overrides).toEqual({})
    expect(effectiveParams({
      state: nulled,
      configValues: { 'demo.target_date': null },
    }).overrides).toEqual({ 'demo.target_date': '2026-06-08' })
    expect(effectiveParams({
      state: absent,
      configValues: { 'demo.target_date': undefined },
    }).overrides).toEqual({ 'demo.target_date': '2026-06-08' })
  })

  it('applies a changed manifest default when the key was not overridden', async () => {
    const effective = effectiveParams({
      state: {
        configParams: {},
        overrides: { 'demo.name': 'manual' },
      },
      configValues: {},
    })
    const newRelease = paramsSchemaFromManifest({
      ...specs,
      'demo.count': { type: 'number', default: 10 },
    })
    await expect(resolveParams({ schema: newRelease.schema, ...effective })).resolves.toEqual({ 'demo.count': 10, 'demo.name': 'manual' })
  })

  it('keeps an override over a changed manifest default', async () => {
    const effective = effectiveParams({
      state: {
        configParams: {},
        overrides: { 'demo.count': '4' },
      },
      configValues: {},
    })
    const newRelease = paramsSchemaFromManifest({
      ...specs,
      'demo.count': { type: 'number', default: 10 },
    })
    await expect(resolveParams({ schema: newRelease.schema, ...effective })).resolves.toEqual({ 'demo.count': 4 })
  })
})

describe('mergeOverrides', () => {
  it('adds new overrides, later values win', () => {
    expect(mergeOverrides({ a: '1', b: '2' }, { b: '3', c: null })).toEqual({ a: '1', b: '3', c: null })
  })
})
