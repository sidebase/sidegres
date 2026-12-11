import type { TransferIo } from '../../../src/cli/transfer.ts'
import { describe, expect, it, vi } from 'vitest'
import { seedReplaceQuestion, seedRunRun, seedSetParams } from '../../../src/cli/commands/seed.ts'
import { startConfirm } from '../../../src/cli/startSeed.ts'
import { formatParams, renderSeedResult, renderSeedStatus, renderSeedVerify } from '../../../src/cli/ui/seed.ts'
import { notSeededStatus } from '../../../src/seed/SeedService.ts'

function hasControl(text: string) {
  return text.includes('\u001B') || text.includes('\r')
}

const base = notSeededStatus({ label: 'acme/app-testdata', sourceId: 'gh:acme/app-testdata' })

function cacheLine(cache: typeof base.cache) {
  return renderSeedStatus({ ...base, cache }).find(line => line.startsWith('  cache'))
}

describe('renderSeedStatus cache line', () => {
  it('shows use, limit and sources', () => {
    expect(cacheLine({ bytes: 3 * 1024 * 1024, limitBytes: 2 * 1024 ** 3, sources: 3 })).toBe('  cache       3.0 MB of 2.0 GB (3 sources)')
    expect(cacheLine({ bytes: 0, limitBytes: 2 * 1024 ** 3, sources: 1 })).toBe('  cache       0 B of 2.0 GB (1 source)')
  })

  it('says no limit with SIDEGRES_SEED_CACHE_MAX=0', () => {
    expect(cacheLine({ bytes: 1536, limitBytes: 0, sources: 2 })).toBe('  cache       1.5 KB, no limit (2 sources)')
  })
})

describe('renderSeedStatus params', () => {
  it('lists every known param, unset ones as (default)', () => {
    const state = {
      schemaVersion: 1 as const,
      sourceId: 'gh:acme/app-testdata',
      label: 'acme/app-testdata',
      version: 'v1',
      manifestSha256: null,
      params: { 'demo.label': 'x' },
      configParams: {},
      overrides: {},
      paramsHash: '',
      buildKey: null,
      seededAt: '2026-12-03T10:41:00.000Z',
      refreshedAt: null,
      files: { refresh: null, verify: null, manifest: null },
      stale: { query: null },
    }
    const lines = renderSeedStatus({
      ...base,
      seeded: state,
      params: { 'demo.target_date': null, 'demo.label': 'x' },
    })
    expect(lines).toContain('  params      demo.target_date = (default), demo.label = x')
  })

  it('escapes terminal controls in label, version and newer version', () => {
    const forged = 'v1\u001B[2J\rforged'
    const state = {
      schemaVersion: 1 as const,
      sourceId: 'gh:acme/app-testdata',
      label: 'acme\u001B]0;x',
      version: forged,
      manifestSha256: null,
      params: {},
      configParams: {},
      overrides: {},
      paramsHash: '',
      buildKey: null,
      seededAt: '2026-12-03T10:41:00.000Z',
      refreshedAt: null,
      files: { refresh: null, verify: null, manifest: null },
      stale: { query: null },
    }
    const lines = renderSeedStatus({
      ...base,
      label: state.label,
      seeded: state,
      newerVersion: forged,
    }).join('\n')
    expect(hasControl(lines)).toBe(false)
    expect(lines).toContain('v1\\u001b[2J\\u000dforged')
    const result = renderSeedResult({
      operation: 'seed',
      label: state.label,
      version: forged,
      tableCount: 1,
      rowCount: 1,
      after: null,
      afterDurationMs: null,
      afterLines: 0,
      afterChangedSchema: false,
      verify: null,
      params: {},
      seedSnapshot: false,
      preSeedSnapshot: false,
      fromCache: false,
      durationMs: 1000,
    }).join('\n')
    expect(hasControl(result)).toBe(false)
  })
})

describe('renderSeedVerify and renderSeedResult', () => {
  it('verify success prints N checks ok', () => {
    expect(renderSeedVerify({ total: 42, failed: [] })).toEqual(['42 checks ok'])
  })

  it('the undo headline names neither the old seed nor its params', () => {
    const lines = renderSeedResult({
      operation: 'seed.undo',
      label: 'acme/app-testdata',
      version: 'v2',
      tableCount: 3,
      rowCount: 10,
      after: null,
      afterDurationMs: null,
      afterLines: 0,
      afterChangedSchema: false,
      verify: null,
      params: { 'demo.target_date': '2026-06-01' },
      seedSnapshot: false,
      preSeedSnapshot: false,
      fromCache: false,
      durationMs: 2000,
    })
    expect(lines[0]).toBe('restored the data from before the seed in 2s')
    expect(lines.join('\n')).not.toContain('acme/app-testdata')
    expect(lines.join('\n')).not.toContain('params')
  })
})

describe('seedReplaceQuestion', () => {
  const details = {
    tableCount: 2,
    rowCount: 4,
    label: 'acme/app-testdata',
    version: 'v1',
  }

  it('promises @pre-seed on a disk server', () => {
    expect(seedReplaceQuestion('localhost:5432', { ...details, memory: false })).toBe('localhost:5432 has 2 tables and 4 rows. Replace it with acme/app-testdata v1? The current data is kept as @pre-seed (sidegres seed undo). Connected clients are disconnected.')
  })

  it('escapes terminal controls in label and version (prompt and menu)', () => {
    const hostile = { ...details, label: 'acme/\u001B[2Japp', version: 'v1\u001B[1A\rYes' }
    expect(seedReplaceQuestion('localhost:5432', hostile)).toContain('with acme/\\u001b[2Japp v1\\u001b[1A\\u000dYes?')
  })

  it('names other objects when there are no tables (CLI, start and menu)', () => {
    const objects = 'no tables but other objects (schemas, views, sequences, functions, types, roles or databases)'
    const empty = {
      ...details,
      tableCount: 0,
      rowCount: 0,
      memory: false,
    }
    expect(seedReplaceQuestion('localhost:5432', empty)).toBe(`localhost:5432 has ${objects}. Replace it with acme/app-testdata v1? The current data is kept as @pre-seed (sidegres seed undo). Connected clients are disconnected.`)
    expect(startConfirm(empty).details[0]).toBe(`It has ${objects} that did not come from a seed`)
  })

  it('says the data is lost on a memory server', () => {
    expect(seedReplaceQuestion('localhost:5432', { ...details, memory: true })).toBe('localhost:5432 has 2 tables and 4 rows. Replace it with acme/app-testdata v1? The current data is lost (memory server). Connected clients are disconnected.')
  })
})

describe('seedRunRun', () => {
  it('rejects an empty --tag before resolving the target', async () => {
    const io = {
      stdout: {
        write: vi.fn(),
      },
      stderr: {
        write: vi.fn(),
      },
      interactive: false,
      ask: vi.fn(async () => 'n'),
      cwd: '/nonexistent',
      setExitCode: vi.fn(),
      onInterrupt: () => () => {},
      exit: vi.fn(),
    } satisfies TransferIo
    await expect(seedRunRun({ tag: '', yes: true }, [], io)).rejects.toMatchObject({
      code: 'USAGE',
      message: '--tag needs a release tag',
    })
    expect(io.stdout.write).not.toHaveBeenCalled()
  })
})

describe('renderSeedVerify', () => {
  it('escapes terminal controls in check ids and titles', () => {
    expect(renderSeedVerify({
      total: 1,
      failed: [
        { id: 'rows\u001B[31m', title: 'ok\rfake ok', ok: false },
      ],
    })).toEqual([
      'verify failed: 1 of 1 checks',
      '  rows\\u001b[31m  ok\\u000dfake ok',
    ])
  })
})

describe('seed params in terminal output', () => {
  it('escapes terminal controls in string params of results, status and the info view', () => {
    const params = { 'demo.label': 'x\u001B[2J\rforged' }
    const result = renderSeedResult({
      operation: 'seed',
      label: 'acme/app-testdata',
      version: 'v1',
      tableCount: 1,
      rowCount: 1,
      after: null,
      afterDurationMs: null,
      afterLines: 0,
      afterChangedSchema: false,
      verify: null,
      params,
      seedSnapshot: false,
      preSeedSnapshot: false,
      fromCache: false,
      durationMs: 1000,
    })
    expect(result).toContain('  params      demo.label=x\\u001b[2J\\u000dforged')
    expect(formatParams(params)).toBe('demo.label = x\\u001b[2J\\u000dforged')
  })
})

describe('seedSetParams', () => {
  it('turns `--set key=` into null (unset); other values stay strings', () => {
    expect(seedSetParams([
      '--set',
      'a=',
      '--set',
      'b=x',
      '--set',
      'c==',
    ])).toEqual({ a: null, b: 'x', c: '=' })
    expect(seedSetParams([])).toBeUndefined()
  })
})
