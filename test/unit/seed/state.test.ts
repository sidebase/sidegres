import type { z } from 'zod'
import type { SeedState } from '../../../src/seed/define.ts'
import type { seedStateSchema } from '../../../src/seed/state.ts'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'
import { afterAll, beforeEach, describe, expect, expectTypeOf, it } from 'vitest'
import { seedDir, seedFilesDir, seedStateFile } from '../../../src/home/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { loadHomeManifest, readSeedState, removeSeedState, writeSeedState } from '../../../src/seed/state.ts'
import { copySeedFiles } from '../../helpers/seedFiles.ts'

const FIXTURE = fileURLToPath(new URL('../../fixtures/seed/basic', import.meta.url))
const TMP_ROOT = fileURLToPath(new URL(`../../.tmp/seed-state-${process.pid}`, import.meta.url))

let homeDir: string
let sourceDir: string

beforeEach(async () => {
  const root = join(TMP_ROOT, randomUUID())
  homeDir = join(root, 'home')
  sourceDir = join(root, 'source')
  await mkdir(homeDir, { recursive: true })
  await mkdir(sourceDir, { recursive: true })
})

afterAll(async () => {
  await rm(TMP_ROOT, { recursive: true, force: true })
})

function state(overrides: Partial<SeedState> = {}): SeedState {
  return {
    schemaVersion: 1,
    sourceId: 'gh:acme/app-testdata',
    label: 'acme/app-testdata',
    version: 'v2026.01.05-test',
    manifestSha256: 'a'.repeat(64),
    params: { 'demo.target_date': '2026-06-01' },
    configParams: { 'demo.target_date': null },
    overrides: { 'demo.target_date': '2026-06-01' },
    paramsHash: 'b'.repeat(64),
    buildKey: null,
    seededAt: '2026-06-01T10:00:00.000Z',
    refreshedAt: null,
    files: { refresh: 'refresh.sql', verify: 'verify.sql', manifest: 'manifest.json' },
    stale: { query: 'SELECT false' },
    afterDurationMs: 1200,
    ...overrides,
  }
}

function warnings() {
  const lines: string[] = []
  return {
    lines,
    logger: {
      ...silentLogger,
      warn: (message: string) => lines.push(message),
    },
  }
}

describe('seed state', () => {
  it('matches the SeedState type', () => {
    expectTypeOf<z.infer<typeof seedStateSchema>>().toEqualTypeOf<SeedState>()
  })

  it('returns null without warning when missing', async () => {
    const { lines, logger } = warnings()
    expect(await readSeedState(homeDir, logger)).toBeNull()
    expect(lines).toEqual([])
  })

  it('writes atomically into an owner-only directory and reads it back', async () => {
    const value = state()
    await writeSeedState(homeDir, value)
    expect(await readSeedState(homeDir, silentLogger)).toEqual(value)
    expect(await readdir(seedDir(homeDir))).toEqual(['state.json'])
    if (process.platform !== 'win32') {
      expect((await stat(seedDir(homeDir))).mode & 0o777).toBe(0o700)
      expect((await stat(seedStateFile(homeDir))).mode & 0o777).toBe(0o600)
    }
    await writeSeedState(homeDir, state({ refreshedAt: '2026-06-08T08:00:00.000Z' }))
    expect((await readSeedState(homeDir, silentLogger))?.refreshedAt).toBe('2026-06-08T08:00:00.000Z')
    expect(await readdir(seedDir(homeDir))).toEqual(['state.json'])
  })

  it('keeps every spec field', async () => {
    await writeSeedState(homeDir, state())
    const json: unknown = JSON.parse(await readFile(seedStateFile(homeDir), 'utf8'))
    expect(Object.keys(json ?? {}).sort()).toEqual([
      'afterDurationMs',
      'buildKey',
      'configParams',
      'files',
      'label',
      'manifestSha256',
      'overrides',
      'params',
      'paramsHash',
      'refreshedAt',
      'schemaVersion',
      'seededAt',
      'sourceId',
      'stale',
      'version',
    ])
  })

  it('rejects writing an invalid state', async () => {
    await expect(writeSeedState(homeDir, state({ seededAt: 'yesterday' }))).rejects.toThrow()
    expect(existsSync(seedStateFile(homeDir))).toBe(false)
  })

  it.each([
    ['not JSON', '{'],
    [
      'wrong schema version',
      JSON.stringify({
        ...state(),
        schemaVersion: 2,
      }),
    ],
    [
      'missing overrides',
      JSON.stringify({
        ...state(),
        overrides: undefined,
      }),
    ],
  ])('returns null with one warning for %s', async (_name, content) => {
    await mkdir(seedDir(homeDir), { recursive: true })
    await writeFile(seedStateFile(homeDir), content)
    const { lines, logger } = warnings()
    expect(await readSeedState(homeDir, logger)).toBeNull()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('Ignoring seed state')
  })
})

describe('copySeedFiles', () => {
  it('replaces the files directory', async () => {
    await writeFile(join(sourceDir, 'refresh.sql'), 'SELECT 1;')
    await writeFile(join(sourceDir, 'verify.sql'), 'SELECT 2;')
    await writeFile(join(sourceDir, 'data.sql'), 'SELECT 3;')
    expect(await copySeedFiles(homeDir, sourceDir, { refresh: 'refresh.sql', verify: 'verify.sql' })).toEqual({ refresh: 'refresh.sql', verify: 'verify.sql', manifest: null })
    expect((await readdir(seedFilesDir(homeDir))).sort()).toEqual(['refresh.sql', 'verify.sql'])

    expect(await copySeedFiles(homeDir, sourceDir, { verify: 'verify.sql' })).toEqual({ refresh: null, verify: 'verify.sql', manifest: null })
    expect(await readdir(seedFilesDir(homeDir))).toEqual(['verify.sql'])
    expect(await readFile(join(seedFilesDir(homeDir), 'verify.sql'), 'utf8')).toBe('SELECT 2;')
    expect((await readdir(seedDir(homeDir))).sort()).toEqual(['files'])
  })

  it('keeps the old copies when a file is missing', async () => {
    await writeFile(join(sourceDir, 'refresh.sql'), 'SELECT 1;')
    await copySeedFiles(homeDir, sourceDir, { refresh: 'refresh.sql' })
    await expect(copySeedFiles(homeDir, sourceDir, { refresh: 'refresh.sql', verify: 'missing.sql' })).rejects.toThrow()
    expect(await readdir(seedFilesDir(homeDir))).toEqual(['refresh.sql'])
    expect((await readdir(seedDir(homeDir))).sort()).toEqual(['files'])
  })

  it('rejects file names with paths', async () => {
    await expect(copySeedFiles(homeDir, sourceDir, { refresh: '../x.sql' })).rejects.toThrow()
  })
})

describe('copySeedFiles leftovers', () => {
  it('removes leftover temp and old directories', async () => {
    await writeFile(join(sourceDir, 'verify.sql'), 'SELECT 2;')
    await copySeedFiles(homeDir, sourceDir, { verify: 'verify.sql' })
    await mkdir(join(seedDir(homeDir), 'files.0b1c.tmp'))
    await mkdir(join(seedDir(homeDir), 'files.0b1d.old'))
    await writeSeedState(homeDir, state())
    expect((await readdir(seedDir(homeDir))).sort()).toEqual(['files', 'state.json'])
    expect(await readdir(seedFilesDir(homeDir))).toEqual(['verify.sql'])
  })

  it('restores files/ from an old copy left by a crash between the renames', async () => {
    await writeFile(join(sourceDir, 'verify.sql'), 'SELECT 2;')
    await copySeedFiles(homeDir, sourceDir, { verify: 'verify.sql' })
    const old = join(seedDir(homeDir), 'files.0b1e.old')
    await rename(seedFilesDir(homeDir), old)
    await mkdir(join(seedDir(homeDir), 'files.0b1f.tmp'))
    await writeSeedState(homeDir, state())
    expect((await readdir(seedDir(homeDir))).sort()).toEqual(['files', 'state.json'])
    expect(await readdir(seedFilesDir(homeDir))).toEqual(['verify.sql'])
  })
})

describe('loadHomeManifest', () => {
  it('rebuilds params schema, refreshOn and stale query from the home copy without the source', async () => {
    await cp(FIXTURE, sourceDir, { recursive: true })
    const files = await copySeedFiles(homeDir, sourceDir, { refresh: 'refresh.sql', verify: 'verify.sql', manifest: 'manifest.json' })
    expect(files).toEqual({ refresh: 'refresh.sql', verify: 'verify.sql', manifest: 'manifest.json' })
    expect((await readdir(seedFilesDir(homeDir))).sort()).toEqual(['manifest.json', 'refresh.sql', 'verify.sql'])
    await rm(sourceDir, { recursive: true })
    const manifest = await loadHomeManifest({
      filesDir: seedFilesDir(homeDir),
      state: state({ files }),
    })
    expect(manifest).toMatchObject({
      refreshOn: ['demo.target_date'],
      requires: { pgMajor: 16, extensions: [] },
      files: { refresh: 'refresh.sql', verify: 'verify.sql', manifest: 'manifest.json' },
    })
    expect(manifest?.staleQuery).toContain('anchor_date')
    expect(await manifest?.params['~standard'].validate({ 'demo.target_date': '2026-06-01' })).toEqual({
      value: { 'demo.target_date': '2026-06-01' },
    })
  })

  it('returns null without a manifest copy', async () => {
    expect(await loadHomeManifest({
      filesDir: seedFilesDir(homeDir),
      state: state({
        files: { refresh: null, verify: null, manifest: null },
      }),
    })).toBeNull()
  })
})

describe('removeSeedState', () => {
  it('removes the whole seed directory and tolerates a missing one', async () => {
    await writeFile(join(sourceDir, 'verify.sql'), 'SELECT 2;')
    await writeSeedState(homeDir, state())
    await copySeedFiles(homeDir, sourceDir, { verify: 'verify.sql' })
    await removeSeedState(homeDir)
    expect(existsSync(seedDir(homeDir))).toBe(false)
    await expect(removeSeedState(homeDir)).resolves.toBeUndefined()
  })
})
