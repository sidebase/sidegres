import type { App, Fixture } from './fixture.ts'
import type { Scope } from './process.ts'
import type { Target } from './targets.ts'
import assert from 'node:assert/strict'
import process from 'node:process'
import { join } from 'pathe'
import pg from 'pg'
import { z } from 'zod'
import { baseEnv, withDb } from './targets.ts'
import { deploy } from './workflow.ts'

export const metricSchema = z.object({
  samples: z.array(z.number().finite().nonnegative()).nonempty(),
  ms: z.number().finite().positive(),
})
export type Metric = z.infer<typeof metricSchema>
export interface BenchSample {
  batch: number
  target: string
  pool: number | null
  name: string
  metric: Metric
}
export type RecordSample = (name: string, metric: Metric, pool?: number) => void
const directSchema = z.object({ prisma_read: metricSchema, prisma_transaction: metricSchema })

function point(ms: number): Metric {
  return {
    samples: [ms],
    ms,
  }
}

export function recordTime(record: RecordSample) {
  return (name: string, ms: number) => record(name, point(ms))
}

async function measure(workers: number, loops: number, run: (id: string) => Promise<void>) {
  const samples: number[] = []
  const start = performance.now()
  const state = await Promise.allSettled(Array.from({ length: workers }, async (_, worker) => {
    for (let index = 0; index < loops; index++) {
      const at = performance.now()
      await run(`${worker}-${index}`)
      samples.push(performance.now() - at)
    }
  }))
  for (const result of state) {
    if (result.status === 'rejected') {
      throw result.reason
    }
  }
  return { samples, ms: performance.now() - start }
}

async function cleanRows(target: Target) {
  await withDb(target.url, db => db.query(`DELETE FROM ${pg.escapeIdentifier(target.schema)}."User" WHERE email != 'seed@verify.invalid'`))
}

export async function bench(scope: Scope, fixture: Fixture, target: Target, label: string, loops: number, record: RecordSample) {
  const time = recordTime(record)
  if (target.coldMs !== undefined) {
    time('db_cold', target.coldMs)
  }
  if (target.spec.kind !== 'url') {
    time('migrate_deploy', await deploy(fixture, target, label))
  }
  await fixture.seed(label, target)
  if (target.stop && target.restart) {
    await target.stop()
    time('db_warm', await target.restart())
  }
  const resources = []
  for (const pool of [1, 10]) {
    const output = await scope.command(`${label}-prisma-p${pool}`, process.execPath, [
      join(fixture.dir, 'measure.ts'),
    ], {
      cwd: fixture.dir,
      env: {
        ...baseEnv,
        DATABASE_URL: target.url,
        NUXT_DATABASE_SCHEMA: target.schema,
        VERIFY_POOL: String(pool),
        VERIFY_ROUNDS: String(loops),
      },
    })
    const measurement = output.split('\n').find(line => line.startsWith('VERIFY_MEASURE '))
    assert.ok(measurement, 'Prisma measurements missing')
    const values = directSchema.parse(JSON.parse(measurement.slice('VERIFY_MEASURE '.length)))
    for (const [name, metric] of Object.entries(values)) {
      record(name, metric, pool)
    }
    await cleanRows(target)
    const appStart = performance.now()
    const app = await fixture.app(`${label}-nuxt-p${pool}`, target, pool)
    record('nuxt_first_query', point(performance.now() - appStart), pool)
    try {
      const first = await app.posts('?take=1')
      assert.equal(first[0]?.title, 'Sidegres seed A')
      const id = z.number().parse(first[0]?.id)
      const samples: number[] = []
      async function round(token: string) {
        async function timed<T>(run: () => Promise<T>) {
          const start = performance.now()
          const value = await run()
          samples.push(performance.now() - start)
          return value
        }

        await timed(() => app.posts('?take=2'))
        const user = await timed(() => app.write(`http-${token}`))
        await timed(() => app.work({ action: 'edit', id, body: null }))
        await timed(() => app.work({ action: 'delete', id: user.id }))
      }
      await measure(pool, 1, token => round(`warm-${token}`))
      samples.length = 0
      const { ms } = await measure(pool, loops, round)
      record('nuxt_crud', { samples, ms }, pool)
      await app.wait('Nuxt pool drained', status => status.waiting === 0 && status.total <= pool)
      await target.inspect()
      resources.push({ pool, appRssMb: await app.rss(), databaseMemoryMb: await target.rss() })
    }
    finally {
      await app.stop()
    }
    await cleanRows(target)
  }
  return resources
}

export async function mixedLoad(scope: Scope, app: App, target: Target, seconds: number) {
  const end = performance.now() + seconds * 1_000
  let next = 0
  const resources = []
  const start = performance.now()
  let sampleAt = start
  while (performance.now() < end) {
    scope.signal.throwIfAborted()
    await measure(4, 4, async () => {
      const index = next++
      await app.posts('?take=2')
      if (index % 4 === 0) {
        const user = await app.write(`soak-${index}`)
        await app.work({ action: 'delete', id: user.id })
      }
    })
    if (performance.now() >= sampleAt) {
      await target.inspect()
      const status = await app.status()
      assert.ok(status.total <= 10)
      resources.push({
        elapsedMs: Math.round(performance.now() - start),
        pool: status.total,
        appRssMb: await app.rss(),
        databaseMemoryMb: await target.rss(),
      })
      sampleAt = performance.now() + 60_000
    }
  }
  return { operations: next, elapsedMs: performance.now() - start, resources }
}

export function targetIdentity(target: Target) {
  const { spec } = target
  return {
    label: spec.label,
    kind: spec.kind,
    sync: spec.sync,
    autoCreateExtension: spec.autoCreateExtension ?? false,
    version: target.version,
    imageId: target.imageId,
  }
}
