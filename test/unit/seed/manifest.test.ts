import type { SeedSection } from '../../../src/seed/manifest.ts'
import { randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { SidegresError } from '../../../src/errors.ts'
import { assertRequirements, isValidDate, MANIFEST_MAX_BYTES, paramsSchemaFromManifest, readManifest, verifyAssets } from '../../../src/seed/manifest.ts'

const FIXTURE = fileURLToPath(new URL('../../fixtures/seed/basic', import.meta.url))
const TMP_ROOT = fileURLToPath(new URL(`../../.tmp/seed-manifest-${process.pid}`, import.meta.url))

const jsonObject = z.record(z.string(), z.unknown())
const sectionShape = z.looseObject({
  sidegres: z.record(z.string(), z.unknown()),
})

let dir: string

beforeEach(async () => {
  dir = join(TMP_ROOT, randomUUID())
  await mkdir(TMP_ROOT, { recursive: true })
  await cp(FIXTURE, dir, { recursive: true })
})

afterAll(async () => {
  await rm(TMP_ROOT, { recursive: true, force: true })
})

async function editManifest(edit: (manifest: z.infer<typeof sectionShape>) => void): Promise<void> {
  const file = join(dir, 'manifest.json')
  const manifest = sectionShape.parse(JSON.parse(await readFile(file, 'utf8')))
  edit(manifest)
  await writeFile(file, JSON.stringify(manifest))
}

async function rejection(promise: Promise<unknown>): Promise<SidegresError> {
  try {
    await promise
  }
  catch (error) {
    if (error instanceof SidegresError)
      return error
    throw error
  }
  throw new Error('expected a rejection')
}

describe('readManifest', () => {
  it('reads the fixture in release mode', async () => {
    const { manifest, section, sha256 } = await readManifest(dir, { requireAssets: true })
    expect(manifest.version).toBe('v2026.01.05-test')
    expect(manifest.anchorDate).toBe('2026-01-05')
    expect(section.steps.map(step => step.file)).toEqual(['structure.sql', 'data.sql'])
    expect(section.params?.['demo.target_date']?.type).toBe('date')
    expect(sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('fails without manifest', async () => {
    await rm(join(dir, 'manifest.json'))
    expect((await rejection(readManifest(dir, { requireAssets: false }))).code).toBe('SEED_MANIFEST_INVALID')
  })

  it('refuses a manifest over 1 MB before reading it', async () => {
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({
      pad: 'x'.repeat(MANIFEST_MAX_BYTES),
    }))
    const error = await rejection(readManifest(dir, { requireAssets: false }))
    expect(error.code).toBe('SEED_MANIFEST_INVALID')
    expect(error.message).toContain('the limit is 1048576 bytes')
  })

  it('fails on invalid JSON', async () => {
    await writeFile(join(dir, 'manifest.json'), '{')
    expect((await rejection(readManifest(dir, { requireAssets: false }))).code).toBe('SEED_MANIFEST_INVALID')
  })

  it('rejects an unknown contract with an update hint', async () => {
    await editManifest((manifest) => {
      manifest.sidegres.contract = 2
    })
    const error = await rejection(readManifest(dir, { requireAssets: false }))
    expect(error.code).toBe('SEED_MANIFEST_INVALID')
    expect(error.message).toContain('sidegres.contract')
    expect(error.message).toContain('Update Sidegres')
  })

  it('reports a missing contract as required, without update hint', async () => {
    await editManifest((manifest) => {
      delete manifest.sidegres.contract
    })
    const error = await rejection(readManifest(dir, { requireAssets: false }))
    expect(error.code).toBe('SEED_MANIFEST_INVALID')
    expect(error.message).toContain('sidegres.contract')
    expect(error.message).not.toContain('Update Sidegres')
  })

  it('rejects a first step that is not replace, naming the zod path', async () => {
    await editManifest((manifest) => {
      manifest.sidegres.steps = [
        { file: 'data.sql', mode: 'merge' },
      ]
    })
    const error = await rejection(readManifest(dir, { requireAssets: false }))
    expect(error.code).toBe('SEED_MANIFEST_INVALID')
    expect(error.message).toContain('sidegres.steps.0.mode')
  })

  it('rejects a later step that is not merge, naming its index', async () => {
    await editManifest((manifest) => {
      manifest.sidegres.steps = [
        { file: 'structure.sql', mode: 'replace' },
        { file: 'data.sql', mode: 'merge' },
        { file: 'data.sql', mode: 'replace' },
      ]
    })
    const error = await rejection(readManifest(dir, { requireAssets: false }))
    expect(error.code).toBe('SEED_MANIFEST_INVALID')
    expect(error.message).toContain('sidegres.steps.2.mode')
    expect(error.message).toContain('step 2 must have mode "merge"')
  })

  it.each([
    '../data.sql',
    'sub/data.sql',
    '..',
    '.',
  ])('rejects file name %s', async (file) => {
    await editManifest((manifest) => {
      manifest.sidegres.verify = { file }
    })
    const error = await rejection(readManifest(dir, { requireAssets: false }))
    expect(error.code).toBe('SEED_MANIFEST_INVALID')
    expect(error.message).toContain('sidegres.verify.file')
  })

  it('rejects a missing referenced file', async () => {
    await rm(join(dir, 'refresh.sql'))
    const error = await rejection(readManifest(dir, { requireAssets: false }))
    expect(error.code).toBe('SEED_MANIFEST_INVALID')
    expect(error.message).toContain('refresh.sql does not exist')
  })

  it('requires referenced files in assets in release mode only', async () => {
    await editManifest((manifest) => {
      manifest.assets = z.array(jsonObject).parse(manifest.assets).filter(asset => asset.name !== 'verify.sql')
    })
    const error = await rejection(readManifest(dir, { requireAssets: true }))
    expect(error.code).toBe('SEED_MANIFEST_INVALID')
    expect(error.message).toContain('verify.sql is referenced but not listed')
    await expect(readManifest(dir, { requireAssets: false })).resolves.toBeDefined()
  })

  it('requires assets in release mode', async () => {
    await editManifest((manifest) => {
      delete manifest.assets
    })
    expect((await rejection(readManifest(dir, { requireAssets: true }))).message).toContain('assets: required')
    await expect(readManifest(dir, { requireAssets: false })).resolves.toBeDefined()
  })

  it('rejects an invalid sha256 and param key', async () => {
    await editManifest((manifest) => {
      manifest.assets = [
        { name: 'data.sql', bytes: 1, sha256: 'ABC' },
      ]
      manifest.sidegres.params = {
        target_date: { type: 'date' },
      }
    })
    const error = await rejection(readManifest(dir, { requireAssets: false }))
    expect(error.message).toContain('assets.0.sha256')
    expect(error.message).toContain('sidegres.params.target_date')
  })

  it('rejects duplicate asset names', async () => {
    await editManifest((manifest) => {
      const assets = z.array(jsonObject).parse(manifest.assets)
      manifest.assets = [
        ...assets,
        ...assets.filter(asset => asset.name === 'data.sql'),
      ]
    })
    const error = await rejection(readManifest(dir, { requireAssets: true }))
    expect(error.code).toBe('SEED_MANIFEST_INVALID')
    expect(error.message).toContain('data.sql')
  })

  it('rejects an empty version', async () => {
    await editManifest((manifest) => {
      manifest.version = ''
    })
    const error = await rejection(readManifest(dir, { requireAssets: false }))
    expect(error.code).toBe('SEED_MANIFEST_INVALID')
    expect(error.message).toContain('version')
  })

  it.each([
    'demo.bad.',
    'demo.bad..name',
    'demo.bad.123',
  ])('rejects the malformed param key %j', async (key) => {
    await editManifest((manifest) => {
      manifest.sidegres.params = {
        [key]: { type: 'string' },
      }
    })
    const error = await rejection(readManifest(dir, { requireAssets: false }))
    expect(error.code).toBe('SEED_MANIFEST_INVALID')
    expect(error.message).toContain(`sidegres.params.${key}`)
  })

  it('rejects a referenced file that links outside the seed dir', async () => {
    const outside = join(TMP_ROOT, `${randomUUID()}-secret.sql`)
    await writeFile(outside, 'SELECT 1;\n')
    await unlink(join(dir, 'verify.sql'))
    await symlink(outside, join(dir, 'verify.sql'))
    const error = await rejection(readManifest(dir, { requireAssets: false }))
    expect(error.code).toBe('SEED_MANIFEST_INVALID')
    expect(error.message).toContain('verify.sql')
    expect(error.message).toContain('outside')
  })

  it('rejects a manifest that links outside the seed dir', async () => {
    const outside = join(TMP_ROOT, `${randomUUID()}-manifest.json`)
    await cp(join(dir, 'manifest.json'), outside)
    await unlink(join(dir, 'manifest.json'))
    await symlink(outside, join(dir, 'manifest.json'))
    const error = await rejection(readManifest(dir, { requireAssets: false }))
    expect(error.code).toBe('SEED_MANIFEST_INVALID')
    expect(error.message).toContain('outside')
  })

  it('checks the manifest link before reading it', async () => {
    const outside = join(TMP_ROOT, `${randomUUID()}-manifest.json`)
    await writeFile(outside, 'not json')
    await unlink(join(dir, 'manifest.json'))
    await symlink(outside, join(dir, 'manifest.json'))
    const error = await rejection(readManifest(dir, { requireAssets: false }))
    expect(error.code).toBe('SEED_MANIFEST_INVALID')
    expect(error.message).toContain('outside')
  })

  it('rejects a manifest that is not a regular file', async () => {
    await unlink(join(dir, 'manifest.json'))
    await mkdir(join(dir, 'manifest.json'))
    const error = await rejection(readManifest(dir, { requireAssets: false }))
    expect(error.code).toBe('SEED_MANIFEST_INVALID')
    expect(error.message).toContain('not a regular file')
  })

  it.each([
    'pg_trgm; rm -rf ~',
    'Vector',
    '1abc',
  ])('rejects the extension name %j', async (name) => {
    await editManifest((manifest) => {
      manifest.sidegres.requires = {
        extensions: [name],
      }
    })
    const error = await rejection(readManifest(dir, { requireAssets: false }))
    expect(error.code).toBe('SEED_MANIFEST_INVALID')
    expect(error.message).toContain('sidegres.requires.extensions.0')
  })

  it('accepts links that stay inside the seed dir', async () => {
    await mkdir(join(dir, 'sql'))
    await cp(join(dir, 'verify.sql'), join(dir, 'sql', 'verify.sql'))
    await unlink(join(dir, 'verify.sql'))
    await symlink(join('sql', 'verify.sql'), join(dir, 'verify.sql'))
    await expect(readManifest(dir, { requireAssets: false })).resolves.toBeDefined()
  })

  it('accepts a file name that starts with two dots', async () => {
    await cp(join(dir, 'data.sql'), join(dir, '..data.sql'))
    await unlink(join(dir, 'data.sql'))
    await editManifest((manifest) => {
      const text = JSON.stringify(manifest).replaceAll('"data.sql"', '"..data.sql"')
      Object.assign(manifest, sectionShape.parse(JSON.parse(text)))
    })
    const { manifest } = await readManifest(dir, { requireAssets: true })
    await expect(verifyAssets(dir, manifest)).resolves.toBeUndefined()
  })

  it('accepts a seed dir reached through a link', async () => {
    const link = `${dir}-link`
    await symlink(dir, link)
    await expect(readManifest(link, { requireAssets: false })).resolves.toBeDefined()
  })

  it('rejects a param default of the wrong type', async () => {
    await editManifest((manifest) => {
      manifest.sidegres.params = {
        'demo.target_date': { type: 'date', default: '2026-02-30' },
      }
    })
    expect((await rejection(readManifest(dir, { requireAssets: false }))).code).toBe('SEED_MANIFEST_INVALID')
  })
})

describe('verifyAssets', () => {
  it('accepts matching files', async () => {
    const { manifest } = await readManifest(dir, { requireAssets: true })
    await expect(verifyAssets(dir, manifest)).resolves.toBeUndefined()
  })

  it('stops before hashing when the signal is aborted', async () => {
    const { manifest } = await readManifest(dir, { requireAssets: true })
    await writeFile(join(dir, 'data.sql'), 'SELECT 1;\n')
    const controller = new AbortController()
    const reason = new Error('cancelled')
    controller.abort(reason)
    await expect(verifyAssets(dir, manifest, undefined, controller.signal)).rejects.toBe(reason)
  })

  it('names the file on a checksum mismatch', async () => {
    const { manifest } = await readManifest(dir, { requireAssets: true })
    await writeFile(join(dir, 'data.sql'), 'SELECT 1;\n')
    const error = await rejection(verifyAssets(dir, manifest))
    expect(error.code).toBe('SEED_CHECKSUM_MISMATCH')
    expect(error.message).toContain('data.sql')
    expect(error.details).toMatchObject({ file: 'data.sql' })
  })

  it('refuses a listed asset that links outside the seed dir without hashing it', async () => {
    const outside = join(TMP_ROOT, `${randomUUID()}-secret.bin`)
    await writeFile(outside, 'secret')
    await symlink(outside, join(dir, 'extra.bin'))
    await editManifest((manifest) => {
      manifest.assets = [
        ...z.array(jsonObject).parse(manifest.assets),
        {
          name: 'extra.bin',
          bytes: 6,
          sha256: '0'.repeat(64),
        },
      ]
    })
    const { manifest } = await readManifest(dir, { requireAssets: false })
    const error = await rejection(verifyAssets(dir, manifest))
    expect(error.code).toBe('SEED_MANIFEST_INVALID')
    expect(error.message).toContain('extra.bin')
    expect(error.message).toContain('outside')
    expect(error.details).toEqual({ file: 'extra.bin' })
  })

  it('checks only listed files in local mode', async () => {
    await editManifest((manifest) => {
      manifest.assets = z.array(jsonObject).parse(manifest.assets).filter(asset => asset.name === 'structure.sql')
    })
    await writeFile(join(dir, 'data.sql'), 'SELECT 1;\n')
    const { manifest } = await readManifest(dir, { requireAssets: false })
    await expect(verifyAssets(dir, manifest)).resolves.toBeUndefined()
  })
})

describe('paramsSchemaFromManifest', () => {
  const { schema, refreshOn } = paramsSchemaFromManifest({
    'demo.target_date': { type: 'date', refresh: true },
    'demo.count': { type: 'number', default: 3 },
    'demo.enabled': { type: 'boolean' },
    'demo.name': { type: 'string', default: null },
  })

  it('lists refresh params', () => {
    expect(refreshOn).toEqual(['demo.target_date'])
  })

  it('coerces string values by type and applies defaults', () => {
    expect(schema.parse({ 'demo.target_date': '2026-06-01', 'demo.enabled': 'true' })).toEqual({
      'demo.target_date': '2026-06-01',
      'demo.count': 3,
      'demo.enabled': true,
    })
    expect(schema.parse({ 'demo.count': '7', 'demo.name': null })).toEqual({ 'demo.count': 7, 'demo.name': null })
  })

  it('allows null', () => {
    expect(schema.parse({ 'demo.target_date': null, 'demo.count': null })).toEqual({ 'demo.target_date': null, 'demo.count': null })
  })

  it.each([
    [
      { 'demo.target_date': '2026-02-30' },
    ],
    [
      { 'demo.target_date': '2026-6-1' },
    ],
    [
      { 'demo.count': 'many' },
    ],
    [
      { 'demo.enabled': 'yes' },
    ],
    [
      { 'demo.unknown': 'x' },
    ],
  ])('rejects %o', (value) => {
    expect(schema.safeParse(value).success).toBe(false)
  })

  it('works through the Standard Schema interface', async () => {
    const result = await schema['~standard'].validate({ 'demo.target_date': '2026-06-01' })
    expect(result).toEqual({
      value: { 'demo.target_date': '2026-06-01', 'demo.count': 3 },
    })
  })

  it('validates calendar dates', () => {
    expect(isValidDate('2028-02-29')).toBe(true)
    expect(isValidDate('2026-02-29')).toBe(false)
    expect(isValidDate('0099-01-01')).toBe(true)
    expect(isValidDate('0000-02-29')).toBe(false)
    expect(isValidDate('0000-01-01')).toBe(false)
    expect(isValidDate('0001-01-01')).toBe(true)
    expect(isValidDate('0099-02-29')).toBe(false)
  })
})

describe('assertRequirements', () => {
  const section: SeedSection = {
    contract: 1,
    steps: [
      { file: 'structure.sql', mode: 'replace' },
    ],
    requires: {
      pgMajor: 16,
      extensions: ['pg_trgm', 'citext'],
    },
  }

  it('passes when everything is loaded', () => {
    expect(() => assertRequirements(section, {
      pgMajor: 17,
      extensions: ['citext', 'pg_trgm'],
    })).not.toThrow()
  })

  it('names -x for missing extensions', () => {
    const error = (() => {
      try {
        assertRequirements(section, {
          pgMajor: 17,
          extensions: ['citext'],
        })
      }
      catch (caught) {
        return caught
      }
    })()
    expect(error).toBeInstanceOf(SidegresError)
    expect(error).toMatchObject({
      code: 'SEED_REQUIREMENT_MISSING',
      details: {
        extensions: ['pg_trgm'],
      },
    })
    expect(String(error)).toContain('-x pg_trgm')
  })

  it('prints -x only for valid extension names', () => {
    const error = (() => {
      try {
        assertRequirements({
          requires: {
            extensions: ['pg_trgm', 'x; rm -rf ~'],
          },
        }, {
          pgMajor: 17,
          extensions: [],
        })
      }
      catch (caught) {
        return caught
      }
    })()
    expect(error).toMatchObject({ code: 'SEED_REQUIREMENT_MISSING' })
    expect(String(error)).toContain('-x pg_trgm')
    expect(String(error)).not.toContain('-x x;')
  })

  it('rejects an older Postgres major', () => {
    expect(() => assertRequirements(section, {
      pgMajor: 15,
      extensions: ['citext', 'pg_trgm'],
    })).toThrow(/Postgres 16/)
  })
})
