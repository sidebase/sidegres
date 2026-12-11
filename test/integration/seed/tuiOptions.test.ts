import type { SeedConfirmInfo } from '../../../src/seed/SeedService.ts'
import process from 'node:process'
import { afterAll, describe, expect, it } from 'vitest'
import { localDir } from '../../../src/seed/adapters/localDir.ts'
import { afterCommand } from '../../../src/seed/after.ts'
import { editManifest, harness, HEAVY_TIMEOUT_MS, rejection, seedDirs } from './helpers.ts'

afterAll(() => seedDirs.cleanup())

const AFTER = [
  process.execPath,
  '-e',
  'console.log("one"); console.log(""); console.error("two \\u0007"); process.stdout.write("three")',
]

describe('seedService.run for the TUI', () => {
  it('asks once mid-run, streams after lines and counts them', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      initial: 'CREATE TABLE client_work (id int); INSERT INTO client_work VALUES (1);',
      definition: seedOptions => localDir('./testdata', { ...seedOptions, after: AFTER }),
    })
    const phases: string[] = []
    const asked: SeedConfirmInfo[] = []
    const lines: Array<[string, string]> = []
    try {
      // `prompt: false` like the TUI: `ask` still counts as consent.
      const result = await target.service.run({
        prompt: false,
        ask: async (info) => {
          asked.push(info)
          return true
        },
        onAfterLine: (line, stream) => lines.push([line, stream]),
        onProgress: progress => phases.push(progress.phase),
      })
      expect(asked).toEqual([
        {
          tableCount: 1,
          rowCount: 1,
          label: 'local:./testdata',
          version: 'v2026.01.05-test',
          memory: false,
        },
      ])
      expect(phases.filter(phase => phase === 'resolve')).toHaveLength(1)
      expect(phases.filter(phase => phase === 'checksum')).toHaveLength(1)
      // Order only within one stream (separate pipes).
      expect(lines.filter(([, stream]) => stream === 'stdout').map(([line]) => line)).toEqual(['one', 'three'])
      expect(lines.filter(([, stream]) => stream === 'stderr').map(([line]) => line)).toEqual(['two \u0007'])
      expect(result.afterLines).toBe(3)
      expect(result.after).toBe(process.execPath)
    }
    finally {
      await target.close()
    }
  })

  it('fails with SEED_DATA_PRESENT when ask declines', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({ initial: 'CREATE TABLE client_work (id int);' })
    try {
      const error = await rejection(target.service.run({
        ask: async () => false,
      }))
      expect(error.code).toBe('SEED_DATA_PRESENT')
      expect(await target.query('SELECT count(*)::int AS n FROM client_work')).toEqual([
        { n: 0 },
      ])
    }
    finally {
      await target.close()
    }
  })

  it('memory reset streams after lines and reports the after duration with the command as progress', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      memory: true,
      definition: seedOptions => localDir('./testdata', { ...seedOptions, after: AFTER }),
    })
    try {
      await target.service.run({ confirm: true })
      const lines: string[] = []
      const ends: number[] = []
      const afterProgress: Array<{ done?: number, detail?: string }> = []
      const result = await target.service.reset({
        onAfterLine: line => lines.push(line),
        onAfterEnd: durationMs => ends.push(durationMs),
        onProgress: (progress) => {
          if (progress.phase === 'after')
            afterProgress.push({ done: progress.done, detail: progress.detail })
        },
      })
      expect(result.operation).toBe('seed.reset')
      expect(lines.sort()).toEqual(['one', 'three', 'two \u0007'])
      expect(ends).toEqual([result.afterDurationMs])
      // Before the command: the staged server starts (no `done`); then the command, named.
      expect(afterProgress[0]?.done).toBeUndefined()
      expect(afterProgress[1]).toEqual({
        done: 0,
        detail: afterCommand(AFTER),
      })
      expect(afterProgress[1]?.detail).toBe(`${process.execPath} …`)
    }
    finally {
      await target.close()
    }
  })

  it('publishes the seed when the after end consumer throws', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: seedOptions => localDir('./testdata', { ...seedOptions, after: AFTER }),
    })
    try {
      const result = await target.service.run({
        onAfterLine: () => {},
        onAfterEnd: () => {
          throw new Error('display gone')
        },
      })
      expect(result.afterDurationMs).toBeTypeOf('number')
      expect(await target.anchor()).toBeDefined()
    }
    finally {
      await target.close()
    }
  })

  it('counts after lines without onAfterLine, and 0 without after', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: seedOptions => localDir('./testdata', { ...seedOptions, after: AFTER }),
    })
    try {
      const afterProgress: Array<{ done?: number, detail?: string }> = []
      const result = await target.service.run({
        onProgress: (progress) => {
          if (progress.phase === 'after')
            afterProgress.push({ done: progress.done, detail: progress.detail })
        },
      })
      expect(result.afterLines).toBe(3)
      // CLI path: no command-start progress (done 0 + the command), only ticks.
      expect(afterProgress.length).toBeGreaterThan(0)
      expect(afterProgress.some(progress => progress.detail !== undefined)).toBe(false)
      expect(afterProgress.some(progress => progress.done === 0 && progress.detail !== undefined)).toBe(false)
      const plain = await harness()
      try {
        expect((await plain.service.run()).afterLines).toBe(0)
      }
      finally {
        await plain.close()
      }
    }
    finally {
      await target.close()
    }
  })
})

describe('seedService.summary for the TUI', () => {
  it('has no stale check for a manifest seed without a stale query', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      prepare: seedDir => editManifest(seedDir, (manifest) => {
        delete manifest.sidegres.stale
      }),
    })
    try {
      await target.service.run({ confirm: true })
      expect(await target.service.summary()).toMatchObject({ hasStaleCheck: false, stale: null })
    }
    finally {
      await target.close()
    }
  })

  it('reports the refresh step, memory, the stale check and typed refresh params', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      const before = await target.service.summary()
      expect(before).toMatchObject({
        hasRefreshStep: true,
        memory: false,
        hasStaleCheck: true,
      })
      await target.service.run({
        confirm: true,
        params: { 'demo.target_date': null },
      })
      const summary = await target.service.summary()
      expect(summary.refreshParams).toEqual(['demo.target_date'])
      expect(summary.refreshParamFields).toEqual([
        {
          key: 'demo.target_date',
          type: 'date',
          description: 'Monday of the week the data is shifted to; default current week',
        },
      ])
    }
    finally {
      await target.close()
    }
  })
})
