import { mkdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { join } from 'pathe'
import pg from 'pg'
import { z } from 'zod'

const USAGE = 'Usage: pnpm bench --url <postgres-url> [--pool <n>] [--label <name>] [--only <a,b>] [--soak <seconds>]'
const CASE_TIMEOUT_MS = 180_000
const TABLE = 'bench_hammer'

const optionsSchema = z.object({
  url: z.string().min(1),
  pool: z.coerce.number().int().positive().default(1),
  label: z.string().min(1).optional(),
  only: z.string().optional(),
  soak: z.coerce.number().int().nonnegative().default(0),
})

interface CaseResult {
  name: string
  durationMs: number
  ok: number
  total: number
  p50?: number
  p95?: number
  errors: Record<string, number>
  timedOut: boolean
}

interface Context {
  pool: pg.Pool
  observer: pg.Client
  soakSeconds: number
}

type CaseFn = (ctx: Context, result: CaseResult, latencies: number[]) => Promise<void>

interface Case {
  name: string
  total: number
  run: CaseFn
}

function parseOptions() {
  const { values } = parseArgs({
    options: {
      url: { type: 'string' },
      pool: { type: 'string' },
      label: { type: 'string' },
      only: { type: 'string' },
      soak: { type: 'string' },
    },
  })
  const parsed = optionsSchema.safeParse(values)
  if (!parsed.success) {
    process.stderr.write(`${USAGE}\n${z.prettifyError(parsed.error)}\n`)
    process.exit(2)
  }
  return parsed.data
}

function errorKey(error: unknown): string {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  const message = error instanceof Error
    ? error.message
    : String(error)
  return message.split('\n').find(Boolean)?.slice(0, 120) ?? 'unknown'
}

function track(result: CaseResult, error: unknown) {
  const key = errorKey(error)
  result.errors[key] = (result.errors[key] ?? 0) + 1
}

function percentile(values: number[], p: number) {
  if (values.length === 0) {
    return undefined
  }
  const sorted = values.toSorted((a, b) => a - b)
  const value = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0
  return Math.round(value * 10) / 10
}

async function timed<T>(latencies: number[], fn: () => Promise<T>) {
  const start = performance.now()
  const value = await fn()
  latencies.push(performance.now() - start)
  return value
}

async function transaction(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<void>) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await fn(client)
    await client.query('COMMIT')
    client.release()
  }
  catch (error) {
    const rolledBack = await client.query('ROLLBACK').then(() => true, () => false)
    client.release(!rolledBack)
    throw error
  }
}

function insert(db: pg.Pool | pg.PoolClient, value: string) {
  return db.query(`INSERT INTO ${TABLE} (v) VALUES ($1)`, [value])
}

function readPage(pool: pg.Pool, limit: number, offset = 0) {
  return pool.query(`SELECT id, v, n FROM ${TABLE} ORDER BY id LIMIT $1 OFFSET $2`, [limit, offset])
}

/** Runs `count` workers in parallel; each worker's errors are counted, not thrown. */
async function workers(count: number, result: CaseResult, fn: (worker: number) => Promise<void>) {
  await Promise.all(Array.from({ length: count }, async (_, worker) => {
    try {
      await fn(worker)
    }
    catch (error) {
      track(result, error)
    }
  }))
}

const cases: Case[] = [
  {
    name: 'latency_select1',
    total: 50,
    run: async ({ pool }, r, lat) => {
      for (let i = 0; i < 50; i++) {
        await timed(lat, () => pool.query('SELECT 1'))
        r.ok++
      }
    },
  },
  {
    name: 'latency_insert',
    total: 50,
    run: async ({ pool }, r, lat) => {
      for (let i = 0; i < 50; i++) {
        await timed(lat, () => insert(pool, `l${i}`))
        r.ok++
      }
    },
  },
  {
    name: 'latency_read_page',
    total: 30,
    run: async ({ pool }, r, lat) => {
      for (let i = 0; i < 30; i++) {
        await timed(lat, () => readPage(pool, 20))
        r.ok++
      }
    },
  },
  {
    name: 'tx_1000_inserts',
    total: 1000,
    run: async ({ pool }, r) => {
      let inserted = 0
      await transaction(pool, async (client) => {
        for (let i = 0; i < 1000; i++) {
          await insert(client, `t${i}`)
          inserted++
        }
      })
      r.ok = inserted
    },
  },
  {
    name: 'parallel_10x_tx_100',
    total: 1000,
    run: ({ pool }, r, lat) => workers(10, r, async (w) => {
      await timed(lat, () => transaction(pool, async (client) => {
        for (let i = 0; i < 100; i++) {
          await insert(client, `p${w}-${i}`)
        }
      }))
      r.ok += 100
    }),
  },
  {
    name: 'parallel_mixed_10w',
    total: 1500,
    run: ({ pool }, r, lat) => workers(10, r, async (w) => {
      for (let i = 0; i < 50; i++) {
        try {
          await timed(lat, async () => {
            const { rows } = await pool.query<{ id: number }>(`INSERT INTO ${TABLE} (v) VALUES ($1) RETURNING id`, [`m${w}-${i}`])
            const id = rows[0]?.id
            if (id === undefined) {
              throw new Error('INSERT ... RETURNING id returned no row')
            }
            await pool.query(`UPDATE ${TABLE} SET n = n + 1 WHERE id = $1`, [id])
            await readPage(pool, 1, i)
          })
          r.ok += 3
        }
        catch (error) {
          track(r, error)
        }
      }
    }),
  },
  {
    name: 'parallel_reads_20',
    total: 200,
    run: ({ pool }, r, lat) => workers(20, r, async () => {
      for (let i = 0; i < 10; i++) {
        try {
          await timed(lat, () => readPage(pool, 50))
          r.ok++
        }
        catch (error) {
          track(r, error)
        }
      }
    }),
  },
  {
    // A slow request holds a transaction open for 3 s; 20 reads run meanwhile.
    name: 'long_tx_blocks_others',
    total: 20,
    run: async ({ pool }, r, lat) => {
      const longTx = transaction(pool, async (client) => {
        await insert(client, 'long')
        await delay(3000)
      }).catch((error: unknown) => track(r, error))
      await delay(100)
      await workers(20, r, async () => {
        await timed(lat, () => readPage(pool, 20))
        r.ok++
      })
      await longTx
    },
  },
  {
    name: 'burst_50_reads',
    total: 50,
    run: ({ pool }, r, lat) => workers(50, r, async () => {
      await timed(lat, () => readPage(pool, 50))
      r.ok++
    }),
  },
  {
    // A dedicated connection must not see an uncommitted row. Blocking until commit (-2) is correct for a serial server.
    name: 'isolation_uncommitted_invisible',
    total: 1,
    run: async ({ pool, observer }, r) => {
      const marker = `iso-${Date.now()}`
      let seen = -1
      let outside: Promise<unknown> = Promise.resolve()
      await transaction(pool, async (client) => {
        await insert(client, marker)
        const query = observer.query<{ c: number }>(`SELECT count(*)::int AS c FROM ${TABLE} WHERE v = $1`, [marker])
        outside = query.catch(() => {})
        const res = await Promise.race([
          query,
          delay(500, null),
        ])
        seen = res
          ? res.rows[0]?.c ?? -1
          : -2
      })
      await outside
      if (seen === 0 || seen === -2) {
        r.ok = 1
      }
      else {
        r.errors[`leak_seen_${seen}`] = 1
      }
    },
  },
  {
    name: 'soak',
    total: 0,
    run: ({ pool, soakSeconds }, r, lat) => {
      const end = Date.now() + soakSeconds * 1000
      return workers(8, r, async (w) => {
        let i = 0
        while (Date.now() < end) {
          i++
          r.total++
          try {
            await timed(lat, async () => {
              if (i % 5 === 0) {
                await transaction(pool, async (client) => {
                  for (let k = 0; k < 20; k++) {
                    await insert(client, `s${w}-${i}-${k}`)
                  }
                })
              }
              else {
                await readPage(pool, 20, i % 50)
              }
            })
            r.ok++
          }
          catch (error) {
            track(r, error)
          }
        }
      })
    },
  },
]

async function runCase(ctx: Context, testCase: Case) {
  const result: CaseResult = {
    name: testCase.name,
    durationMs: 0,
    ok: 0,
    total: testCase.total,
    errors: {},
    timedOut: false,
  }
  const latencies: number[] = []
  const start = performance.now()
  const abort = new AbortController()
  const outcome = await Promise.race([
    testCase.run(ctx, result, latencies).then(() => 'done', (error: unknown) => {
      track(result, error)
      return 'done'
    }),
    delay(CASE_TIMEOUT_MS, 'timeout', { signal: abort.signal }).catch(() => 'done'),
  ])
  abort.abort()
  result.timedOut = outcome === 'timeout'
  result.durationMs = Math.round(performance.now() - start)
  result.p50 = percentile(latencies, 0.5)
  result.p95 = percentile(latencies, 0.95)
  process.stdout.write(`${JSON.stringify(result)}\n`)
  return result
}

function maskUrl(url: string) {
  return url.replace(/\/\/[^@/]*@/, '//***@')
}

function defaultLabel(url: string, pool: number) {
  const parsed = URL.parse(url)
  return `${parsed?.hostname ?? 'db'}-${parsed?.port || '5432'}-pool${pool}`
}

async function main() {
  const options = parseOptions()
  const only = options.only?.split(',').map(name => name.trim())
  const selected = cases.filter(c => only
    ? only.includes(c.name)
    : c.name !== 'soak' || options.soak > 0)
  const label = options.label ?? defaultLabel(options.url, options.pool)
  const pool = new pg.Pool({ connectionString: options.url, max: options.pool })
  pool.on('error', () => {})
  const observer = new pg.Client({ connectionString: options.url })
  const loadBefore = os.loadavg()
  const started = Date.now()
  const results: CaseResult[] = []
  let serverVersion = 'unknown'
  let stoppedAfter: string | null = null
  try {
    await observer.connect()
    const version = await observer.query<{ server_version: string }>('SHOW server_version')
    serverVersion = version.rows[0]?.server_version ?? serverVersion
    await pool.query(`DROP TABLE IF EXISTS ${TABLE}`)
    await pool.query(`CREATE TABLE ${TABLE} (id serial PRIMARY KEY, v text NOT NULL, n int NOT NULL DEFAULT 0)`)
    const ctx: Context = { pool, observer, soakSeconds: options.soak }
    for (const testCase of selected) {
      const result = await runCase(ctx, testCase)
      results.push(result)
      if (result.timedOut) {
        // Its queries may still run; stop so they cannot overlap the next case.
        stoppedAfter = result.name
        process.stderr.write(`${result.name} timed out after ${CASE_TIMEOUT_MS} ms; remaining cases skipped\n`)
        break
      }
    }
    if (stoppedAfter === null) {
      await pool.query(`DROP TABLE IF EXISTS ${TABLE}`).catch(() => {})
    }
  }
  catch (error) {
    process.stderr.write(`FATAL ${error instanceof Error
      ? error.stack ?? error.message
      : String(error)}\n`)
    results.push({
      name: 'fatal',
      durationMs: 0,
      ok: 0,
      total: 1,
      errors: { [errorKey(error)]: 1 },
      timedOut: false,
    })
  }
  const cpus = os.cpus()
  const summary = {
    label,
    url: maskUrl(options.url),
    pool: options.pool,
    serverVersion,
    startedAt: new Date(started).toISOString(),
    totalMs: Date.now() - started,
    stoppedAfter,
    machine: {
      platform: `${os.platform()} ${os.release()}`,
      cpu: cpus[0]?.model ?? 'unknown',
      cores: cpus.length,
      memoryGb: Math.round(os.totalmem() / 1024 ** 3),
      node: process.version,
      loadBefore: loadBefore.map(v => Math.round(v * 100) / 100),
      loadAfter: os.loadavg().map(v => Math.round(v * 100) / 100),
    },
    results,
  }
  const dir = join(import.meta.dirname, 'results')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${label}-${summary.startedAt.replace(/[:.]/g, '-')}.json`)
  writeFileSync(file, `${JSON.stringify(summary, null, 2)}\n`)
  process.stdout.write(`TOTAL ${summary.totalMs}ms (load ${summary.machine.loadBefore.join(' ')} -> ${summary.machine.loadAfter.join(' ')})\n${file}\n`)
  await Promise.race([
    Promise.all([
      pool.end(),
      observer.end(),
    ]),
    delay(2000),
  ]).catch(() => {})
  const failed = results.some(r => r.timedOut || Object.keys(r.errors).length > 0)
  process.exit(failed
    ? 1
    : 0)
}

main().catch((error: unknown) => {
  process.stderr.write(`FATAL ${String(error)}\n`)
  process.exit(1)
})
