import type { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { appendFile, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'

/** `ok`: the step must succeed. `{ error }`: it must fail with this Prisma error code. */
export type StepExpectation = 'ok' | { error: string }

export interface ScenarioExpectations {
  borrow: StepExpectation
  /** Borrow lines the server must log for the borrow step; `null` = not checked. */
  borrowLogLines: number | null
}

interface TxOptions {
  maxWait?: number
  timeout?: number
}

interface ScenarioTx {
  user: {
    create: (args: { data: { email: string, name?: string } }) => Promise<{ id: number }>
  }
  tag: {
    create: (args: { data: { label: string } }) => Promise<{ id: number }>
  }
  $executeRawUnsafe: (query: string) => Promise<number>
}

/** The part of a generated Prisma client the scenario uses; satisfied by Prisma 6 and 7 clients of the shared schema. */
export interface ScenarioClient extends ScenarioTx {
  user: ScenarioTx['user'] & {
    count: () => Promise<number>
    update: (args: { where: { id: number }, data: { role: 'ADMIN' } }) => Promise<{ role: string }>
    delete: (args: { where: { id: number } }) => Promise<{ id: number }>
  }
  post: {
    create: (args: {
      data: {
        title: string
        author: { connect: { id: number } }
        tags: { connectOrCreate: Array<{ where: { label: string }, create: { label: string } }> }
      }
    }) => Promise<{ id: number }>
    findMany: (args: {
      where?: { authorId: number }
      include: { tags: true }
      take?: number
    }) => Promise<Array<{ title: string, tags: Array<{ label: string }> }>>
    count: (args: { where: { authorId: number } }) => Promise<number>
  }
  tag: ScenarioTx['tag'] & {
    count: (args: { where: { label: { startsWith: string } } }) => Promise<number>
  }
  $transaction: <R>(fn: (tx: ScenarioTx) => Promise<R>, options?: TxOptions) => Promise<R>
  $queryRawUnsafe: <R>(query: string) => Promise<R>
  $disconnect: () => Promise<void>
}

export interface ScenarioPool {
  query: <Row extends Record<string, unknown>>(config: { name: string, text: string }) => Promise<{ rows: Row[] }>
  end: () => Promise<void>
}

export interface ScenarioEnv {
  databaseUrl: string
  shadowUrl: string
  extensionMode: 'manual' | 'migration' | 'auto-create'
  /** Disposable server started with a positive borrowing threshold. */
  borrowDatabaseUrl: string
  borrowLogFile: string | null
}

export interface ScenarioOptions {
  label: string
  /** Fixture directory: holds `node_modules/.bin/prisma` and the assembled `prisma/` folder. */
  cwd: string
  env: ScenarioEnv
  prisma: ScenarioClient
  borrowPrisma: ScenarioClient
  createPool: (connectionString: string) => ScenarioPool
  /** Prisma 6 needs `--skip-generate` on `migrate dev` and `db push`; Prisma 7 removed the flag. */
  skipGenerateFlag: boolean
  expectations: ScenarioExpectations
}

export interface StepResult {
  name: string
  ok: boolean
  ms: number
  detail: string
}

const BORROW_LINE = 'ran inside the open transaction of'
const CLI_TIMEOUT_MS = 180_000
const BORROW_LOG_WAIT_MS = 3000
const BORROW_LOG_POLL_MS = 50
/** After the expected lines appeared: a late extra line must still break the exact count. */
const BORROW_LOG_GRACE_MS = 300
const ADDED_MODEL = '\nmodel Note {\n  id   Int    @id @default(autoincrement())\n  text String\n}\n'
const ADDED_MIGRATION = 'add_note'

class StepFailure extends Error {}

function log(line: string) {
  process.stdout.write(`${line}\n`)
}

function fail(message: string): never {
  throw new StepFailure(message)
}

function check(condition: boolean, message: string) {
  if (!condition) {
    fail(message)
  }
}

function errorCode(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : null
}

function describe(error: unknown) {
  const text = error instanceof Error
    ? error.message
    : String(error)
  return text.trim().split('\n').slice(-6).join(' | ')
}

function requireEnv(name: string) {
  const value = process.env[name]
  if (!value) {
    throw new Error(`Environment variable ${name} is required`)
  }
  return value
}

/** `DATABASE_URL` and `SHADOW_DATABASE_URL` are also read by the Prisma CLI itself. */
export function readScenarioEnv(): ScenarioEnv {
  const databaseUrl = requireEnv('DATABASE_URL')
  const mode = process.env.SIDEGRES_PRISMA_FIXTURE
  const extensionMode = mode === 'auto-create' || mode === 'migration'
    ? mode
    : 'manual'
  if (extensionMode !== 'manual' && new URL(databaseUrl).hostname !== '127.0.0.1') {
    throw new Error('Fixture resets require a runner-owned loopback database')
  }
  return {
    databaseUrl,
    shadowUrl: requireEnv('SHADOW_DATABASE_URL'),
    extensionMode,
    borrowDatabaseUrl: requireEnv('BORROW_DATABASE_URL'),
    borrowLogFile: process.env.SIDEGRES_BORROW_LOG || null,
  }
}

function runPrisma(cwd: string, args: string[], fixtureReset = false) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(join(cwd, 'node_modules', '.bin', 'prisma'), args, {
      cwd,
      env: {
        ...process.env,
        PRISMA_HIDE_UPDATE_MESSAGE: '1',
        CHECKPOINT_DISABLE: '1',
        PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION: fixtureReset
          ? 'Reset the disposable database started by the verification runner.'
          : undefined,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString()
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), CLI_TIMEOUT_MS)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (code === 0) {
        resolve(output)
        return
      }
      reject(new StepFailure(`prisma ${args.join(' ')} exited with ${code ?? signal}: ${output.trim().split('\n').slice(-8).join(' | ')}`))
    })
  })
}

async function countBorrowLines(logFile: string) {
  const text = await readFile(logFile, 'utf8')
  return text.split(BORROW_LINE).length - 1
}

function delay(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms))
}

async function waitForBorrowLines(logFile: string, before: number, expected: number) {
  const deadline = Date.now() + BORROW_LOG_WAIT_MS
  let seen = await countBorrowLines(logFile) - before
  while (seen < expected && Date.now() < deadline) {
    await delay(BORROW_LOG_POLL_MS)
    seen = await countBorrowLines(logFile) - before
  }
  await delay(BORROW_LOG_GRACE_MS)
  return await countBorrowLines(logFile) - before
}

/** For steps that expect an error: a failing helper statement must not count as the expected error. */
async function helper<T>(promise: Promise<T>) {
  try {
    return await promise
  }
  catch (error) {
    fail(`helper statement failed: ${describe(error)}`)
  }
}

/** Sends the named statement `s0` on every pool connection until stopped, the way a running app would. */
function startStatementLoop(pool: ScenarioPool, workers: number) {
  const state = { running: true }
  let queries = 0
  let firstError: unknown = null
  const loops = Array.from({ length: workers }, async () => {
    while (state.running && firstError === null) {
      try {
        await pool.query({ name: 's0', text: 'SELECT 1 AS one' })
        queries++
      }
      catch (error) {
        firstError = error
      }
    }
  })
  return async () => {
    state.running = false
    await Promise.all(loops)
    return { queries, error: firstError }
  }
}

async function findMigration(cwd: string, suffix: string) {
  const dir = join(cwd, 'prisma', 'migrations')
  const name = (await readdir(dir)).find(entry => entry.endsWith(`_${suffix}`))
  return name
    ? readFile(join(dir, name, 'migration.sql'), 'utf8')
    : null
}

async function underActiveConnections(options: ScenarioOptions, run: () => Promise<unknown>) {
  const pool = options.createPool(options.env.databaseUrl)
  const stop = startStatementLoop(pool, 4)
  try {
    await run()
  }
  finally {
    const loop = await stop()
    await pool.end()
    check(loop.error === null, `statement loop failed: ${describe(loop.error)}`)
    check(loop.queries > 0, 'statement loop sent no queries')
  }
}

async function assertTrigram(prisma: ScenarioClient) {
  const [result] = await prisma.$queryRawUnsafe<Array<{ active: boolean, indexed: boolean }>>(`
    SELECT public.similarity('test', 'test') = 1 AS active,
      EXISTS (
        SELECT 1 FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'Post' AND indexname = 'Post_title_idx'
          AND indexdef LIKE '%gin_trgm_ops%'
      ) AS indexed
  `)
  check(result?.active === true && result.indexed, 'expected pg_trgm and the Prisma-declared trigram index')
}

export async function runScenario(options: ScenarioOptions): Promise<StepResult[]> {
  const { cwd, env, prisma, borrowPrisma, expectations } = options
  const skipGenerate = options.skipGenerateFlag
    ? ['--skip-generate']
    : []
  const results: StepResult[] = []
  let aborted = false

  async function step(name: string, expectation: StepExpectation, run: () => Promise<void>, critical = false) {
    if (aborted) {
      results.push({
        name,
        ok: false,
        ms: 0,
        detail: 'skipped after a failed setup step',
      })
      log(`${name} fail 0 skipped`)
      return
    }
    const started = performance.now()
    let ok: boolean
    let detail = ''
    try {
      await run()
      ok = expectation === 'ok'
      if (!ok) {
        detail = `expected ${typeof expectation === 'object'
          ? expectation.error
          : ''}, but it succeeded`
      }
    }
    catch (error) {
      const code = errorCode(error)
      ok = typeof expectation === 'object' && !(error instanceof StepFailure) && code === expectation.error
      detail = ok
        ? `expected ${code}`
        : describe(error)
    }
    const ms = Math.round(performance.now() - started)
    results.push({ name, ok, ms, detail })
    log(`${name} ${ok ? 'ok' : 'fail'} ${ms}${detail
      ? ` ${detail}`
      : ''}`)
    if (!ok && critical) {
      aborted = true
    }
  }

  log(`# ${options.label}`)

  await step('migrate_deploy', 'ok', async () => {
    const output = await runPrisma(cwd, ['migrate', 'deploy'])
    check(output.includes('20260101000400_add_post_title_trgm_index'), 'last migration was not applied')
    await assertTrigram(prisma)
  }, true)

  await step('migrate_redeploy', 'ok', async () => {
    const output = await runPrisma(cwd, ['migrate', 'deploy'])
    check(output.includes('No pending migrations'), 'redeploy should find no pending migrations')
  }, true)

  await step('migrate_dev_shadow', 'ok', async () => {
    await appendFile(join(cwd, 'prisma', 'schema.prisma'), ADDED_MODEL)
    await underActiveConnections(options, () => runPrisma(cwd, [
      'migrate',
      'dev',
      '--create-only',
      '--name',
      ADDED_MIGRATION,
      ...skipGenerate,
    ]))
    const sql = await findMigration(cwd, ADDED_MIGRATION)
    check(sql?.includes('CREATE TABLE "Note"') === true, 'migrate dev did not write the expected migration')
  }, true)

  await step('fresh_shadow', 'ok', async () => {
    const pool = options.createPool(env.shadowUrl)
    try {
      const { rows: [state] } = await pool.query<{ active: boolean, empty: boolean }>({
        name: 'fresh_shadow',
        text: `SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') AS active,
          to_regclass('public."Post"') IS NULL AS empty`,
      })
      check(state?.empty === true && state.active === false, 'shadow must be fresh and leave extension creation to migrations')
    }
    finally {
      await pool.end()
    }
  }, true)

  await step('migrate_dev_apply', 'ok', async () => {
    await underActiveConnections(options, () => runPrisma(cwd, ['migrate', 'dev', ...skipGenerate]))
    await prisma.$executeRawUnsafe('SELECT count(*) FROM "Note"')
  }, true)

  await step('db_push', 'ok', async () => {
    await runPrisma(cwd, ['db', 'push', ...skipGenerate])
    await prisma.$executeRawUnsafe('SELECT count(*) FROM "Note"')
  }, true)

  await step('crud_relations', 'ok', async () => {
    const user = await prisma.user.create({
      data: { email: 'ada@example.com', name: 'Ada' },
    })
    const tags = {
      connectOrCreate: ['news', 'tech'].map(label => ({
        where: { label },
        create: { label },
      })),
    }
    await prisma.post.create({
      data: {
        title: 'First post',
        author: {
          connect: { id: user.id },
        },
        tags,
      },
    })
    await prisma.post.create({
      data: {
        title: 'Second post',
        author: {
          connect: { id: user.id },
        },
        tags,
      },
    })
    const posts = await prisma.post.findMany({
      where: { authorId: user.id },
      include: { tags: true },
    })
    check(posts.length === 2, `expected 2 posts, got ${posts.length}`)
    check(posts.every(post => post.tags.map(tag => tag.label).sort().join(',') === 'news,tech'), 'post tags do not match')
    const updated = await prisma.user.update({
      where: { id: user.id },
      data: { role: 'ADMIN' },
    })
    check(updated.role === 'ADMIN', `expected role ADMIN, got ${updated.role}`)
    await prisma.user.delete({
      where: { id: user.id },
    })
    check(await prisma.post.count({
      where: { authorId: user.id },
    }) === 0, 'posts were not deleted with their author')
  })

  await step('tx_1000_inserts', 'ok', async () => {
    await prisma.$transaction(async (tx) => {
      for (let i = 0; i < 1000; i++) {
        await tx.tag.create({
          data: { label: `bulk-${i}` },
        })
      }
    }, { maxWait: 10_000, timeout: 60_000 })
    const count = await prisma.tag.count({
      where: {
        label: { startsWith: 'bulk-' },
      },
    })
    check(count === 1000, `expected 1000 rows, got ${count}`)
  })

  await step('parallel_10_tx', 'ok', async () => {
    await Promise.all(Array.from({ length: 10 }, (_, t) => prisma.$transaction(async (tx) => {
      for (let i = 0; i < 20; i++) {
        await tx.tag.create({
          data: { label: `parallel-${t}-${i}` },
        })
      }
    }, { maxWait: 30_000, timeout: 30_000 })))
    const count = await prisma.tag.count({
      where: {
        label: { startsWith: 'parallel-' },
      },
    })
    check(count === 200, `expected 200 rows, got ${count}`)
  })

  await step('parallel_50_reads', 'ok', async () => {
    const user = await prisma.user.create({
      data: { email: 'reader@example.com' },
    })
    await prisma.post.create({
      data: {
        title: 'Read me',
        author: {
          connect: { id: user.id },
        },
        tags: {
          connectOrCreate: [
            {
              where: { label: 'read' },
              create: { label: 'read' },
            },
          ],
        },
      },
    })
    const reads = await Promise.all(Array.from({ length: 50 }, () => prisma.post.findMany({
      include: { tags: true },
      take: 10,
    })))
    check(reads.every(posts => posts.some(post => post.title === 'Read me')), 'a read missed the committed row')
  })

  await step('rollback', 'ok', async () => {
    const marker = new Error('rollback marker')
    const outcome = await prisma.$transaction(async (tx) => {
      await tx.tag.create({
        data: { label: 'rollback-0' },
      })
      throw marker
    }).then(() => null, (error: unknown) => error)
    check(outcome === marker, `transaction did not reject with the marker: ${describe(outcome)}`)
    const count = await prisma.tag.count({
      where: {
        label: { startsWith: 'rollback-' },
      },
    })
    check(count === 0, 'rolled back row is visible')
  })

  await step('borrow_prisma_extension_lookup', expectations.borrow, async () => {
    if (new URL(env.borrowDatabaseUrl).hostname !== '127.0.0.1') {
      fail('The borrowing fixture requires a disposable loopback database')
    }
    await borrowPrisma.$executeRawUnsafe('CREATE TABLE "Tag" (id serial PRIMARY KEY, label text UNIQUE NOT NULL)')
    const logFile = env.borrowLogFile
    if (expectations.borrowLogLines !== null && !logFile) {
      fail('SIDEGRES_BORROW_LOG is required to count borrow lines')
    }
    const before = logFile
      ? await countBorrowLines(logFile)
      : 0
    await borrowPrisma.$transaction(async (tx) => {
      await helper(tx.$executeRawUnsafe(`INSERT INTO "Tag" (label) VALUES ('borrow-owner')`))
      await tx.tag.create({
        data: { label: 'borrow-derived' },
      })
    }, { maxWait: 10_000, timeout: 4000 })
    const count = await borrowPrisma.tag.count({
      where: {
        label: { startsWith: 'borrow-derived-1' },
      },
    })
    check(count === 1, 'extension lookup must see the uncommitted row')
    if (logFile && expectations.borrowLogLines !== null) {
      const lines = await waitForBorrowLines(logFile, before, expectations.borrowLogLines)
      check(lines === expectations.borrowLogLines, `expected ${expectations.borrowLogLines} borrow log line(s), got ${lines}`)
    }
  })

  await step('borrow_disabled_by_default', { error: 'P2028' }, async () => {
    await prisma.$transaction(async (tx) => {
      await helper(tx.$executeRawUnsafe('SELECT 1'))
      await prisma.$executeRawUnsafe('SELECT 1')
    }, { maxWait: 10_000, timeout: 2000 })
  })

  if (env.extensionMode !== 'manual') {
    const reset = () => underActiveConnections(options, () => runPrisma(cwd, [
      'migrate',
      'reset',
      '--force',
      ...skipGenerate,
      ...(options.skipGenerateFlag
        ? ['--skip-seed']
        : []),
    ], true))
    await step('migrate_reset', 'ok', async () => {
      await reset()
      await assertTrigram(prisma)
      check(await prisma.user.count() === 0, 'migration reset must remove pre-reset rows')
    }, true)
    await step('db_push_force_reset', 'ok', async () => {
      const push = () => underActiveConnections(options, () => runPrisma(cwd, [
        'db',
        'push',
        '--force-reset',
        '--accept-data-loss',
        ...skipGenerate,
      ], true))
      if (env.extensionMode === 'auto-create') {
        await push()
      }
      else {
        const error = await push().then(() => null, (error: unknown) => error)
        check(error instanceof StepFailure && error.message.includes('operator class "gin_trgm_ops" does not exist'), `expected missing gin_trgm_ops in migration-managed mode: ${describe(error)}`)
        await reset()
      }
      await assertTrigram(prisma)
      await prisma.user.create({
        data: { email: 'reset@example.com' },
      })
      check(await prisma.user.count() === 1, 'client must see the write after reset')
    }, true)
  }

  return results
}

/** Runs the scenario, disconnects both clients and sets a non-zero exit code on any unexpected result. */
export async function runScenarioAndExit(options: ScenarioOptions) {
  try {
    const results = await runScenario(options)
    if (results.some(result => !result.ok)) {
      process.exitCode = 1
    }
  }
  catch (error) {
    process.stderr.write(`${options.label}: ${error instanceof Error
      ? error.stack
      : String(error)}\n`)
    process.exitCode = 1
  }
  finally {
    await Promise.allSettled([
      options.prisma.$disconnect(),
      options.borrowPrisma.$disconnect(),
    ])
  }
}
