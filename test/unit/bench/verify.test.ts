import type { BenchSample } from '../../../bench/verify/performance.ts'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'
import { describe, expect, it } from 'vitest'
import { createScope } from '../../../bench/verify/process.ts'
import { assessSoakMemory, baselineSchema, compatibleDockerControls, findings, missingMeasurements, SOAK_SECONDS, summarize, table } from '../../../bench/verify/report.ts'

function sample(target: string, samples: number[], ms: number, name = 'nuxt_crud'): BenchSample {
  return {
    batch: 1,
    target,
    pool: 10,
    name,
    metric: { samples, ms },
  }
}

function soakSamples(rss: (minute: number) => number | null) {
  return Array.from({ length: 30 }, (_, minute) => ({
    elapsedMs: minute * 60_000 + 1,
    pool: 8,
    appRssMb: 700,
    databaseMemoryMb: rss(minute),
  }))
}

describe('verification reporting', () => {
  it('aggregates tail latencies and compares matched durability settings', () => {
    const rows = summarize([
      sample('sidegres-sync', [1, 2, 10, 20], 30),
      sample('sidegres-sync', [5, 19], 60),
      sample('docker18', [5], 5),
      sample('docker18-sync', [10], 10),
    ])
    expect(rows[0]).toMatchObject({
      observations: 6,
      repetitions: 2,
      p50: 5,
      p95: 20,
      p99: 20,
    })
    expect(table(rows, new Map([
      ['sidegres-sync', true],
    ]))).toContain('| sidegres-sync | 10 | nuxt_crud | 5 | 20 | 20 | 33.33 | 2.00x |')
  })

  it('gates Sidegres against absolute budgets and substantial regressions', () => {
    const reference = summarize([
      sample('sidegres', [70, 90], 100),
      sample('sidegres', [1, 2], 100, 'prisma_read'),
    ])
    const current = summarize([
      sample('sidegres', [70, 121], 150),
      sample('sidegres', [1, 3], 100, 'prisma_read'),
      sample('docker18', [200], 200),
    ])
    expect(findings(current, reference).map(item => item.message)).toEqual([
      'sidegres nuxt_crud pool 10 p95 121 ms exceeds 100 ms',
      'sidegres nuxt_crud pool 10 p95 regressed from 90 to 121 ms',
      'sidegres nuxt_crud pool 10 throughput fell from 20 to 13.33 ops/s',
    ])
  })

  it('uses warmed and final RSS medians so short spikes do not fail a stable soak', () => {
    const samples = soakSamples((minute) => {
      if (minute < 5 || minute === 7 || minute === 28) {
        return 2_500
      }
      return minute < 25
        ? 500
        : 540
    })
    expect(assessSoakMemory('sidegres', SOAK_SECONDS, samples)).toEqual({
      warmedRssMiB: 500,
      endingRssMiB: 540,
      growthMiB: 40,
      overBudget: false,
    })
  })

  it.each([
    { warmed: 500, ending: 1_012, overBudget: false },
    { warmed: 1_200, ending: 1_800, overBudget: false },
    { warmed: 600, ending: 1_113, overBudget: true },
  ])('checks both memory thresholds, from $warmed to $ending MiB', ({ warmed, ending, overBudget }) => {
    const samples = soakSamples(minute => minute < 25
      ? warmed
      : ending)
    expect(assessSoakMemory('sidegres', SOAK_SECONDS, samples)).toMatchObject({ overBudget })
  })

  it('does not gate Docker, external targets, shortened soaks or unavailable RSS', () => {
    const samples = soakSamples(minute => minute < 25
      ? 500
      : 2_000)
    expect(assessSoakMemory('docker', SOAK_SECONDS, samples)).toBeUndefined()
    expect(assessSoakMemory('url', SOAK_SECONDS, samples)).toBeUndefined()
    expect(assessSoakMemory('sidegres', SOAK_SECONDS - 1, samples)).toBeUndefined()
    expect(assessSoakMemory('sidegres', SOAK_SECONDS, soakSamples(minute => minute === 25
      ? null
      : 500))).toBeNull()
  })

  it('keeps workflow restarts out of performance comparisons and checks their absolute budget', () => {
    const rows = summarize([
      {
        ...sample('sidegres-sync', [450], 450, 'db_warm'),
        pool: null,
      },
      {
        ...sample('docker18-sync', [500], 500, 'db_warm'),
        pool: null,
      },
      {
        ...sample('sidegres-dev', [1_100], 1_100, 'db_warm'),
        pool: null,
        batch: 0,
      },
    ])
    expect(rows.find(row => row.target === 'sidegres-sync')).toMatchObject({ repetitions: 1, p95: 450 })
    expect(table(rows, new Map([
      ['sidegres-dev', true],
      ['sidegres-sync', true],
    ]))).toContain('| sidegres-dev | - | db_warm | 1100 | 1100 | 1100 | - | - |')
    expect(findings(rows, rows.filter(row => row.target !== 'sidegres-dev'))).toEqual([
      { key: 'sidegres-dev db_warm:budget', message: 'sidegres-dev db_warm p95 1100 ms exceeds 1000 ms' },
    ])
  })

  it('reports control drift alongside the original failures when image, version and commit mode match', () => {
    const reference = summarize([
      sample('sidegres-sync', [60, 90], 100),
      sample('docker18-sync', [50, 70], 100),
    ])
    const current = summarize([
      sample('sidegres-sync', [70, 121], 150),
      sample('docker18-sync', [65, 110], 160),
    ])
    const docker = {
      kind: 'docker' as const,
      label: 'docker18-sync',
      sync: true,
      version: '18.6',
      imageId: 'sha256:1',
    }
    const failures = findings(current, reference)
    const flagged = findings(current, reference, compatibleDockerControls([docker], [docker]))
    expect(flagged.map(item => item.message)).toEqual(failures.map(item => item.message))
    expect(flagged.map(item => item.controlDrift)).toEqual([
      undefined,
      {
        target: 'docker18-sync',
        metric: 'p95Ms',
        baseline: 70,
        current: 110,
      },
      {
        target: 'docker18-sync',
        metric: 'opsPerSecond',
        baseline: 20,
        current: 12.5,
      },
    ])
    for (const different of [
      { ...docker, label: 'docker18' },
      { ...docker, sync: false },
      { ...docker, version: '18.7' },
      { ...docker, imageId: 'sha256:2' },
      { ...docker, imageId: undefined },
    ]) {
      expect(findings(current, reference, compatibleDockerControls([docker], [different]))).toEqual(failures)
    }
  })

  it('accepts historical baseline data without recorded target identities', () => {
    const baseline = baselineSchema.parse({
      format: 1,
      profile: 'full',
      fingerprint: 'host',
      diagnostic: false,
      loops: 20,
      errors: [],
      samples: [
        sample('sidegres', [20], 20),
      ],
    })
    expect(baseline.targets).toEqual([])
  })

  it('rejects a missing workload or partial measurement in either commit mode', () => {
    const targets = [
      { label: 'sidegres', kind: 'sidegres' as const },
      { label: 'sidegres-sync', kind: 'sidegres' as const },
    ]
    const samples: BenchSample[] = []
    for (const { label } of targets) {
      for (const name of ['db_cold', 'db_warm', 'migrate_deploy']) {
        samples.push({
          ...sample(label, [1], 1, name),
          pool: null,
        })
      }
      for (const pool of [1, 10]) {
        for (const name of [
          'nuxt_first_query',
          'nuxt_crud',
          'prisma_read',
          'prisma_transaction',
        ]) {
          const count = name === 'nuxt_first_query'
            ? 1
            : pool * (name === 'nuxt_crud'
              ? 8
              : 2)
          samples.push({
            ...sample(label, Array.from<number>({ length: count }).fill(1), 1, name),
            pool,
          })
        }
      }
    }
    expect(missingMeasurements(samples, targets, 2, 1)).toEqual([])
    const missing = samples.filter(row => row.name !== 'db_warm' || row.target !== 'sidegres')
    missing.find(row => row.name === 'nuxt_crud' && row.target === 'sidegres-sync' && row.pool === 10)?.metric.samples.pop()
    expect(missingMeasurements(missing, targets, 2, 1)).toEqual([
      'sidegres db_warm needs 1 repetitions of 1 observations',
      'sidegres-sync nuxt_crud pool 10 needs 1 repetitions of 80 observations',
    ])
  })
})

describe('verification process supervision', () => {
  it('detects unexpected exits and redacts credentials in the failure artifact', async () => {
    const run = await mkdtemp(fileURLToPath(new URL('../../.tmp/verify-unit-', import.meta.url)))
    const scope = createScope(run)
    scope.hide('disposable-secret')
    try {
      const child = scope.launch(
        'crash',
        process.execPath,
        ['-e', 'require("node:fs").writeSync(2, "disposable-secret postgres://postgres:other@localhost/test\\n"); process.exit(42)'],
      )
      await child.closed
      expect(() => child.check()).toThrow('exited unexpectedly (42)')
      expect(await readFile(join(run, 'crash.log'), 'utf8')).toBe('[redacted] [database URL]\n')
      const live = scope.launch('owned', process.execPath, ['-e', 'setInterval(() => {}, 500)'])
      await scope.close()
      await expect(live.closed).resolves.toMatchObject({ signal: 'SIGTERM' })
      expect(() => live.check()).not.toThrow()
    }
    finally {
      await scope.close()
      await rm(run, { recursive: true, force: true })
    }
  })
})
