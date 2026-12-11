import type { BenchSample, mixedLoad } from './performance.ts'
import type { TargetSpec } from './targets.ts'
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { metricSchema } from './performance.ts'

export const SOAK_SECONDS = 30 * 60

const budgets: Record<string, number> = {
  db_warm: 1_000,
  db_cold: 3_000,
  nuxt_crud: 100,
  nuxt_route_reload: 3_000,
  crash_recovery: 4_000,
}

export function missingMeasurements(samples: BenchSample[], targets: Pick<TargetSpec, 'label' | 'kind'>[], loops: number, repetitions: number) {
  const errors: string[] = []
  for (const target of targets) {
    function check(name: string, pool: number | null, observations: number) {
      const measured = samples.filter(sample => sample.target === target.label && sample.name === name && sample.pool === pool)
      if (measured.length !== repetitions || measured.some(sample => sample.metric.samples.length !== observations)) {
        errors.push(`${target.label} ${name}${pool === null
          ? ''
          : ` pool ${pool}`} needs ${repetitions} repetitions of ${observations} observations`)
      }
    }
    if (target.kind !== 'url') {
      for (const name of ['db_warm', 'db_cold', 'migrate_deploy']) {
        check(name, null, 1)
      }
    }
    for (const pool of [1, 10]) {
      check('nuxt_first_query', pool, 1)
      check('nuxt_crud', pool, pool * loops * 4)
      check('prisma_read', pool, pool * loops)
      check('prisma_transaction', pool, pool * loops)
    }
  }
  return errors
}

const targetIdentitySchema = z.object({
  label: z.string(),
  kind: z.enum(['sidegres', 'docker', 'url']),
  sync: z.boolean(),
  version: z.string(),
  imageId: z.string().optional(),
})

type TargetIdentity = z.infer<typeof targetIdentitySchema>

export const baselineSchema = z.object({
  format: z.literal(1),
  profile: z.literal('full'),
  fingerprint: z.string(),
  diagnostic: z.literal(false),
  loops: z.number(),
  errors: z.array(z.string()).length(0),
  targets: z.array(targetIdentitySchema).default([]),
  samples: z.array(z.object({
    batch: z.number(),
    target: z.string(),
    pool: z.number().nullable(),
    name: z.string(),
    metric: metricSchema,
  })).nonempty(),
})

export async function readBaseline(file: string, fingerprint: string, loops: number, targets: Pick<TargetSpec, 'label' | 'kind'>[]) {
  const baseline = baselineSchema.parse(JSON.parse(await readFile(file, 'utf8')))
  if (fingerprint !== baseline.fingerprint || loops !== baseline.loops) {
    throw new Error('Baseline needs the same host, Node version, and workload size')
  }
  const measured = baseline.samples.filter(sample => sample.batch > 0)
  const batches = new Set(measured.map(sample => sample.batch))
  batches.add(1)
  const incomplete = [...batches].flatMap(batch => missingMeasurements(measured.filter(sample => sample.batch === batch), targets, loops, 5))
  if (incomplete.length > 0) {
    throw new Error(`Baseline is incomplete:\n${incomplete.join('\n')}`)
  }
  return { samples: measured, targets: baseline.targets }
}

function percentile(values: number[], p: number) {
  const sorted = values.toSorted((a, b) => a - b)
  return numberAt(sorted, Math.ceil(sorted.length * p) - 1)
}

function numberAt(values: number[], index: number) {
  return Math.round((values[index] ?? 0) * 100) / 100
}

type SoakSamples = Awaited<ReturnType<typeof mixedLoad>>['resources']

function rssMedian(samples: SoakSamples) {
  const values = samples.map(sample => sample.databaseMemoryMb).filter(value => value !== null)
  return values.length === 5
    ? values.toSorted((a, b) => a - b)[2]
    : undefined
}

export function assessSoakMemory(kind: TargetSpec['kind'], seconds: number, samples: SoakSamples) {
  if (kind !== 'sidegres' || seconds < SOAK_SECONDS) {
    return undefined
  }
  const warmedRssMiB = rssMedian(samples.filter(({ elapsedMs }) => elapsedMs >= 5 * 60_000 && elapsedMs < 10 * 60_000))
  const endingRssMiB = rssMedian(samples.slice(-5))
  if (warmedRssMiB === undefined || endingRssMiB === undefined) {
    return null
  }
  const growthMiB = endingRssMiB - warmedRssMiB
  return {
    warmedRssMiB,
    endingRssMiB,
    growthMiB,
    overBudget: growthMiB > 512 && endingRssMiB > warmedRssMiB * 1.5,
  }
}

export function summarize(samples: BenchSample[]) {
  const groups = new Map<string, BenchSample[]>()
  for (const sample of samples) {
    const key = `${sample.target}:${sample.pool ?? '-'}:${sample.name}`
    const group = groups.get(key) ?? []
    group.push(sample)
    groups.set(key, group)
  }
  return [
    ...groups.values(),
  ].map(([first, ...rest]) => {
    if (first === undefined) {
      throw new Error('Empty measurement group')
    }
    const group = [first, ...rest]
    const values = group.flatMap(row => row.metric.samples)
    return {
      target: first.target,
      pool: first.pool,
      name: first.name,
      repetitions: group.length,
      observations: values.length,
      p50: percentile(values, 0.50),
      p95: percentile(values, 0.95),
      p99: percentile(values, 0.99),
      ops: percentile(group.map(row => 1_000 * row.metric.samples.length / row.metric.ms), 0.5),
    }
  })
}

type Summary = ReturnType<typeof summarize>
type Measurement = Summary[number]

export interface ControlDrift {
  target: string
  metric: 'p95Ms' | 'opsPerSecond'
  baseline: number
  current: number
}

interface Finding {
  key: string
  message: string
  controlDrift?: ControlDrift
}

export function compatibleDockerControls(current: Iterable<TargetIdentity>, baseline: TargetIdentity[]) {
  const compatible = new Set<string>()
  for (const target of current) {
    if (target.kind === 'docker' && target.imageId && baseline.some(previous => previous.kind === 'docker'
      && previous.label === target.label
      && previous.sync === target.sync
      && previous.version === target.version
      && previous.imageId === target.imageId)) {
      compatible.add(target.label)
    }
  }
  return compatible
}

function docker18Label(sync?: boolean) {
  return sync ? 'docker18-sync' : 'docker18'
}

function matchingMeasurement(rows: Summary, row: Measurement, target: string) {
  return rows.find(value => value.target === target && value.name === row.name && value.pool === row.pool)
}

function latencyRegressed(row: Measurement, previous: Measurement) {
  return row.p95 > previous.p95 * 1.2 && row.p95 - previous.p95 > 10
}

function throughputRegressed(row: Measurement, previous: Measurement) {
  return row.pool !== null && row.observations > row.repetitions && row.ops < previous.ops * 0.85
}

export function findings(current: Summary, baseline?: Summary, dockerControls?: ReadonlySet<string>) {
  const errors: Finding[] = []
  for (const row of current) {
    if (row.target !== 'sidegres' && row.target !== 'sidegres-sync' && row.target !== 'sidegres-dev') {
      continue
    }
    const name = `${row.target} ${row.name}${row.pool === null
      ? ''
      : ` pool ${row.pool}`}`
    const budget = budgets[row.name]
    if (budget !== undefined && (row.name !== 'nuxt_crud' || row.pool === 10) && row.p95 > budget) {
      errors.push({ key: `${name}:budget`, message: `${name} p95 ${row.p95} ms exceeds ${budget} ms` })
    }
    if (!baseline || row.target === 'sidegres-dev') {
      continue
    }
    const previous = matchingMeasurement(baseline, row, row.target)
    if (previous === undefined) {
      errors.push({ key: `${name}:missing`, message: `${name} missing from baseline` })
      continue
    }
    const dockerTarget = docker18Label(row.target === 'sidegres-sync')
    const docker = dockerControls?.has(dockerTarget)
      ? matchingMeasurement(current, row, dockerTarget)
      : undefined
    const previousDocker = docker && matchingMeasurement(baseline, row, dockerTarget)
    if (latencyRegressed(row, previous)) {
      const finding: Finding = { key: `${name}:latency`, message: `${name} p95 regressed from ${previous.p95} to ${row.p95} ms` }
      if (docker && previousDocker && latencyRegressed(docker, previousDocker)) {
        finding.controlDrift = {
          target: dockerTarget,
          metric: 'p95Ms',
          baseline: previousDocker.p95,
          current: docker.p95,
        }
      }
      errors.push(finding)
    }
    if (throughputRegressed(row, previous)) {
      const finding: Finding = { key: `${name}:throughput`, message: `${name} throughput fell from ${previous.ops} to ${row.ops} ops/s` }
      if (docker && previousDocker && throughputRegressed(docker, previousDocker)) {
        finding.controlDrift = {
          target: dockerTarget,
          metric: 'opsPerSecond',
          baseline: previousDocker.ops,
          current: docker.ops,
        }
      }
      errors.push(finding)
    }
  }
  return errors.toSorted((a, b) => a.message.localeCompare(b.message))
}

export function table(rows: Summary, modes: Map<string, boolean>) {
  const lines = ['| Target | Pool | Workload | p50 ms | p95 ms | p99 ms | ops/s | p95 vs Docker 18 |', '| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |']
  for (const row of rows) {
    const reference = docker18Label(modes.get(row.target))
    const docker = row.target === reference || row.target === 'sidegres-dev'
      ? undefined
      : matchingMeasurement(rows, row, reference)
    const ratio = docker?.p95
      ? `${(row.p95 / docker.p95).toFixed(2)}x`
      : '-'
    const throughput = row.observations === row.repetitions
      ? '-'
      : row.ops
    lines.push(`| ${row.target} | ${row.pool ?? '-'} | ${row.name} | ${row.p50} | ${row.p95} | ${row.p99} | ${throughput} | ${ratio} |`)
  }
  return `${lines.join('\n')}\n`
}
