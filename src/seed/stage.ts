import type { PGliteInstance } from '../database/index.ts'
import type { Logger } from '../logger.ts'
import type { BuiltDatabase, OperationContext, TransferService } from '../transfer/index.ts'
import type { ResolvedSeed, SeedDb, SeedDefinition, SeedImportOptions, SeedSqlOptions, VerifyRow } from './define.ts'
import type { SeedVerifyResult } from './schemas.ts'
import type { HookDbHandle } from './sql.ts'
import { isAbsolute, resolve } from 'pathe'
import { z } from 'zod'
import { Database, EXTENSION_POLICY_SETTING } from '../database/index.ts'
import { DEFAULT_BORROW_AFTER_MS } from '../defaults.ts'
import { adoptForeignError, SidegresError } from '../errors.ts'
import { ShadowDatabases, TransactionSharing } from '../prisma/index.ts'
import { createWireServer, databaseUrl, readServerParams } from '../server/index.ts'
import { applySql, assertReadable, buildReplacement, errorMessage, excludedTables, prepareReplacementPolicy, schemaFingerprint } from '../transfer/index.ts'
import { runHook } from './hookTimeout.ts'
import { verifyRowSchema } from './schemas.ts'
import { assertNoTransactionBoundary, inSeedTransaction, serialQueue, withHookDb } from './sql.ts'

export const STAGE_HOST = '127.0.0.1'
export const STAGE_MAX_CONNECTIONS = 20

export type SeedPhase = 'apply' | 'after' | 'verify' | 'stage'

/** Custom verify hooks are plain JavaScript: their rows are checked, not trusted. */
export function parseVerifyRows(value: unknown): VerifyRow[] {
  const rows = z.array(verifyRowSchema).safeParse(value)
  if (!rows.success) {
    const issue = rows.error.issues[0]
    const where = issue === undefined || issue.path.length === 0
      ? ''
      : ` (${issue.path.map(String).join('.')}: ${issue.message})`
    throw new SidegresError('SEED_FAILED', `Seed verify must return { id: string, title: string, ok: boolean }[]${where}`, {
      details: { phase: 'verify' },
    })
  }
  return rows.data
}

export interface BuildSeedOptions {
  definition: SeedDefinition
  resolved: ResolvedSeed
  /** Validated params, passed to the hooks. */
  params: unknown
  /** Runs `after` against the temporary server URL; returns its duration. No wire server without it. */
  runAfter?: (url: string) => Promise<number>
  /** Runs the verify step on the staged instance after apply, before `after` (no wire server yet). */
  verify?: (db: SeedDb) => Promise<VerifyRow[]>
}

export interface BuildSeedResult {
  built: BuiltDatabase
  afterDurationMs: number | null
  /** `after` changed the user tables or their columns; `false` without `after`. */
  afterChangedSchema: boolean
  verify: SeedVerifyResult | null
}

function passThrough(error: unknown): error is SidegresError {
  return error instanceof SidegresError && (error.code === 'ABORTED' || error.code.startsWith('SEED_'))
}

/** An abort shows as `ABORTED` even when a hook surfaced it as another error (e.g. a fetch `AbortError`). */
function isAbortLike(signal: AbortSignal, error: unknown): boolean {
  return signal.aborted && (error === signal.reason || (error instanceof Error && error.name === 'AbortError'))
}

export function seedFailed(signal: AbortSignal, phase: SeedPhase, thrown: unknown, file?: string): SidegresError {
  const error = adoptForeignError(thrown)
  if (!(error instanceof SidegresError) && isAbortLike(signal, error))
    return new SidegresError('ABORTED', 'The seed was aborted', { cause: error })
  if (passThrough(error))
    return error
  const where = file === undefined
    ? ''
    : ` in ${file}`
  return new SidegresError('SEED_FAILED', `Seed ${phase} failed${where}: ${errorMessage(error)}`, {
    cause: error,
    details: {
      phase,
      ...(file === undefined
        ? {}
        : { file }),
    },
  })
}

/** Runs a cleanup step; while another error is pending, its failure is logged instead of replacing that error. */
async function cleanup(logger: Logger, pending: boolean, what: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn()
  }
  catch (error) {
    if (!pending)
      throw error
    logger.warn(`Seed: could not ${what} after an earlier failure:`, error)
  }
}

interface StageDb {
  /** A `SeedDb` for one hook, with its own queue. */
  open: (phase: 'apply' | 'verify') => HookDbHandle
  sizeBytes: () => number
  setUrl: (url: string | null) => void
  resetSession: () => Promise<void>
}

function createStageDb(instance: PGliteInstance, context: OperationContext, dir: string, logger: Logger): StageDb {
  const { pglite } = instance
  let calls = 0
  let sizeBytes = 0
  let url: string | null = null

  async function resetSession() {
    await pglite.exec(instance.sessionResetSql)
  }

  /** PGlite often swallows an engine exit: later calls return nothing, and the next phase would get the blame. */
  async function assertEngineAlive() {
    let alive = false
    try {
      alive = (await pglite.query<{ alive: number }>('SELECT 1 AS alive')).rows[0]?.alive === 1
    }
    catch (error) {
      throw new SidegresError('PGLITE_EXITED', `PGlite stopped while running this file; the staged database cannot run queries any more (${errorMessage(error)})`, { cause: error })
    }
    if (!alive) {
      throw new SidegresError('PGLITE_EXITED', 'PGlite stopped while running this file; the staged database cannot run queries any more')
    }
  }

  function open(phase: 'apply' | 'verify'): HookDbHandle {
    const queue = serialQueue()

    function step<T>(fn: () => Promise<T>): Promise<T> {
      // Counted at call time, so `replace` after a parallel earlier call still fails.
      calls++
      return queue(async () => {
        context.checkAborted()
        let pending = false
        try {
          return await fn()
        }
        catch (error) {
          pending = true
          throw error
        }
        finally {
          await cleanup(logger, pending, 'reset the session', resetSession)
        }
      })
    }

    // Each call runs in its own transaction: hook SQL must not end it.
    const noBoundary = (sql: string) => assertNoTransactionBoundary(sql, head => new SidegresError('USAGE', `Seed ${phase} SQL must not control the transaction (${head}); each call runs in its own transaction`))

    const db: SeedDb = {
      get url() {
        return url
      },
      async import(file: string, options: SeedImportOptions = {}) {
        const mode = options.mode ?? 'merge'
        if (mode === 'replace' && calls > 0) {
          throw new SidegresError('SEED_FAILED', `Seed apply failed in ${file}: mode "replace" is only valid for the first step`, {
            details: { phase: 'apply', file },
          })
        }
        const path = isAbsolute(file)
          ? file
          : resolve(dir, file)
        await step(async () => {
          const { size } = await assertReadable(path)
          sizeBytes += size
          context.progress('apply', undefined, undefined, file)
          await applySql(pglite, path, { context, settings: options.settings })
          await assertEngineAlive()
        }).catch((error: unknown) => {
          throw seedFailed(context.signal, phase, error, file)
        })
      },
      async exec(sql: string, options: SeedSqlOptions = {}) {
        await step(() => noBoundary(sql).then(() => inSeedTransaction(pglite, options, async () => {
          await pglite.exec(sql)
        })))
      },
      async query<T = Record<string, unknown>>(sql: string, params?: unknown[], options: SeedSqlOptions = {}) {
        return step(() => noBoundary(sql).then(() => inSeedTransaction(pglite, options, async () => (await pglite.query<T>(sql, params)).rows)))
      },
    }
    return {
      db,
      close: () => queue.close(() => new SidegresError('SEED_FAILED', `Seed ${phase} already finished; a db call after it was refused`, {
        details: { phase },
      })),
    }
  }

  return {
    open,
    sizeBytes: () => sizeBytes,
    setUrl: (value) => {
      url = value
    },
    resetSession,
  }
}

/** The live extension policy, so `after` sees what the published database will do (pg_trgm, `public` restore). */
async function withExtensionPolicy(staged: PGliteInstance, enabled: boolean | undefined): Promise<PGliteInstance> {
  await prepareReplacementPolicy(staged, enabled)
  if (enabled !== true)
    return staged
  const instance = { ...staged, sessionResetSql: `${staged.sessionResetSql} SET ${EXTENSION_POLICY_SETTING} TO on;` }
  await instance.pglite.exec(instance.sessionResetSql)
  return instance
}

async function runAfterOnWire(staged: PGliteInstance, stage: StageDb, service: TransferService, logger: Logger, runAfter: (url: string) => Promise<number>): Promise<number> {
  const { extensions, synchronousCommit, autoCreateExtension } = service.options
  const instance = await withExtensionPolicy(staged, autoCreateExtension)
  const database = new Database(instance, {
    options: { borrowAfterMs: DEFAULT_BORROW_AFTER_MS, backgroundTasks: false },
    logger,
  })
  const wire = await createWireServer({
    database,
    sharing: new TransactionSharing({ logger }),
    shadow: new ShadowDatabases({
      options: {
        shadowDatabase: false,
        extensions,
        synchronousCommit,
        borrowAfterMs: DEFAULT_BORROW_AFTER_MS,
      },
      logger,
    }),
    options: {
      port: 0,
      hosts: [STAGE_HOST],
      mainDatabaseAliases: new Set(),
      serverParams: await readServerParams(instance),
      maxConnections: STAGE_MAX_CONNECTIONS,
    },
    logger,
  })
  let pending = false
  try {
    const url = databaseUrl(STAGE_HOST, wire.port)
    stage.setUrl(url)
    return await runAfter(url)
  }
  catch (error) {
    pending = true
    throw error
  }
  finally {
    stage.setUrl(null)
    await cleanup(logger, pending, 'close the temporary wire server', () => wire.close())
    await cleanup(logger, pending, 'reset the session', stage.resetSession)
  }
}

/**
 * apply → session reset → (with verify: replacement policy → verify) → extension policy → temp wire server → after → close wire → session reset →
 * (replacement policy, counts, close). Verify checks the release schema before `after` migrates it, with the published extensions.
 * Any failure closes the wire server first, then discards the staged data.
 */
export async function buildSeed(service: TransferService, context: OperationContext, options: BuildSeedOptions): Promise<BuildSeedResult> {
  const { definition, resolved } = options
  const logger = service.logger
  let stageDb: StageDb | undefined
  try {
    const { built, result } = await buildReplacement({
      dataDir: service.home.dataDir,
      options: service.options,
      context,
      sizeBytes: () => stageDb?.sizeBytes() ?? 0,
      failureCode: 'SEED_FAILED',
      source: definition.label,
    }, async (instance) => {
      const stage = createStageDb(instance, context, resolved.dir, logger)
      stageDb = stage
      try {
        await withHookDb(() => stage.open('apply'), db => runHook(definition, 'apply', context.signal, signal => definition.apply({
          dir: resolved.dir,
          resolved,
          params: structuredClone(options.params),
          db,
          signal,
          progress: context.progress,
          logger,
        })), context)
      }
      catch (error) {
        throw seedFailed(context.signal, 'apply', error)
      }
      context.checkAborted()

      let verify: SeedVerifyResult | null = null
      const verifyStage = options.verify
      if (verifyStage !== undefined) {
        await prepareReplacementPolicy(instance, service.options.autoCreateExtension)
        context.progress('checks')
        let rows: VerifyRow[]
        try {
          rows = parseVerifyRows(await withHookDb(() => stage.open('verify'), db => verifyStage(db), context))
        }
        catch (error) {
          throw seedFailed(context.signal, 'verify', error)
        }
        const failed = rows.filter(row => !row.ok)
        verify = { total: rows.length, failed }
        if (failed.length > 0) {
          throw new SidegresError('SEED_VERIFY_FAILED', `Seed verify failed: ${failed.length} of ${rows.length} checks failed (${failed.map(row => row.id).join(', ')})`, {
            details: { total: rows.length, failed },
          })
        }
        context.checkAborted()
      }

      let afterDurationMs: number | null = null
      let afterChangedSchema = false
      if (options.runAfter !== undefined) {
        context.progress('after')
        // Outside the `after` try: a failing fingerprint is not an `after` failure.
        const fingerprint = () => schemaFingerprint(instance.pglite, excludedTables(service))
        const before = await fingerprint()
        try {
          afterDurationMs = await runAfterOnWire(instance, stage, service, logger, options.runAfter)
        }
        catch (error) {
          throw seedFailed(context.signal, 'after', error)
        }
        afterChangedSchema = await fingerprint() !== before
        context.checkAborted()
      }
      return { afterDurationMs, afterChangedSchema, verify }
    })
    return { built, ...result }
  }
  catch (thrown) {
    const error = adoptForeignError(thrown)
    throw error instanceof SidegresError
      ? error
      : seedFailed(context.signal, 'stage', error)
  }
}
