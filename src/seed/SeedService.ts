import type { SeedSummary } from '../control/status.ts'
import type { Logger } from '../logger.ts'
import type { BuiltDatabase, OperationContext, OperationOptions, ProgressCallback, TransferService, WithLock } from '../transfer/index.ts'
import type { SeedCacheRemoved } from './cache.ts'
import type { LiveCounts } from './consent.ts'
import type { ParamsSchema, ResolvedManifest, ResolvedSeed, SeedAuto, SeedContext, SeedDb, SeedDefinition, SeedHome, SeedState, VerifyRow } from './define.ts'
import type { LiveDbOptions } from './liveDb.ts'
import type { ParamIssue, ParamValues } from './params.ts'
import type { seedConfirmInfoSchema, SeedResult, SeedStatus, SeedVerifyResult } from './schemas.ts'
import type { StagedSeedFiles } from './state.ts'
import { readdir, stat } from 'node:fs/promises'
import process from 'node:process'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'pathe'
import { z } from 'zod'
import { PG_MAJOR } from '../database/index.ts'
import { MEMORY_DATA_DIR } from '../defaults.ts'
import { adoptForeignError, SidegresError } from '../errors.ts'
import { deleteSnapshot, discardSwap, PRE_SEED_SNAPSHOT, readSnapshot, renameSnapshot, SEED_SNAPSHOT, seedDir, seedFilesDir, stagedPreSeedName } from '../home/index.ts'
import { escapeControl } from '../logger.ts'
import { assertReplacementAvailable, countRows, countTables, errorMessage, hasUserObjects, restoreSnapshot, saveSnapshot } from '../transfer/index.ts'
import { afterCommand, afterLabel, afterOutputTail, runAfter } from './after.ts'
import { describeLiveData } from './consent.ts'
import { runHook } from './hookTimeout.ts'
import { inLiveTransaction, withReadOnlyDb } from './liveDb.ts'
import { assertRequirements } from './manifest.ts'
import { assertStorable, classifyChanges, effectiveParams, mergeOverrides, paramsHash, resolveParams } from './params.ts'
import { hasUndefinedObject, schemaChangedError } from './schemaChange.ts'
import { cachedNewerVersion, pruneSeedCache, seedCacheUsage } from './schemas.ts'
import { buildSeed, parseVerifyRows, seedFailed } from './stage.ts'
import { isDetached, loadHomeManifest, readSeedState, removeSeedState, stageSeedFiles, writeSeedState } from './state.ts'

export type SeedConfirmInfo = z.infer<typeof seedConfirmInfoSchema>

/** `signal` fires when the seed is cancelled or the server closes; the service then stops waiting and fails with `ABORTED`. */
export type SeedConfirm = (info: SeedConfirmInfo, signal: AbortSignal) => Promise<boolean>

const paramIssues = z.object({
  issues: z.array(z.object({
    path: z.string(),
    message: z.string(),
  })),
})

/** A refresh whose SQL committed although its seed state write failed. */
const refreshApplied = z.object({
  phase: z.literal('refresh-state'),
  applied: z.literal(true),
})

export interface SeedRunOptions extends OperationOptions {
  /** Release tag (`--tag`); only for sources with versions. */
  version?: string
  /** Version the user approved in a confirmation; a different resolved version fails (the source changed meanwhile). */
  expectVersion?: string
  /** Manual overrides (`--set`); merged into the stored ones, later wins. */
  params?: Record<string, unknown>
  /** Non-refresh params keep their seeded raw inputs, as a refresh applies them: seed again with the values a failed refresh used. */
  keepFullParams?: boolean
  /** Skips `seedConfirm` when the database is not empty. */
  confirm?: boolean
  /** `false`: never calls `seedConfirm`; a non-empty database without `confirm` fails with `SEED_DATA_PRESENT` (control requests). */
  prompt?: boolean
  /**
   * The caller asks after `SEED_DATA_PRESENT` and resends with `confirm`: the refusal comes after resolving, so it names
   * the version. Otherwise a run no one can approve is refused before the source is resolved.
   */
  confirmLater?: boolean
  /** `false` skips the verify step (`--no-verify`). */
  verify?: boolean
  /** Per-call consent when data is present; replaces `seedConfirm` (and `prompt`) for this run. */
  ask?: (info: SeedConfirmInfo) => Promise<boolean>
  /** Each non-blank output line of an `after` command; it is then not logged here: the caller records it. */
  onAfterLine?: (line: string, stream: 'stdout' | 'stderr') => void
  /** The `after` command succeeded, measured as `SeedResult.afterDurationMs`. */
  onAfterEnd?: (durationMs: number) => void
}

/** Memory server: the reset seeds again, with its `after` step. */
export interface SeedResetOptions extends OperationOptions, Pick<SeedRunOptions, 'onAfterLine' | 'onAfterEnd'> {}

export interface SeedRefreshOptions extends OperationOptions {
  params?: Record<string, unknown>
}

export interface SeedOperations {
  run: (options?: SeedRunOptions) => Promise<SeedResult>
  refresh: (options?: SeedRefreshOptions) => Promise<SeedResult>
  reset: (options?: SeedResetOptions) => Promise<SeedResult>
  /** Restores `@pre-seed` and removes the seed state. `SNAPSHOT_NOT_FOUND` without one. */
  undo: (options?: OperationOptions) => Promise<SeedResult>
  verify: (options?: OperationOptions) => Promise<SeedVerifyResult>
  status: (options?: OperationOptions) => Promise<SeedStatus>
  prune: (options?: { all?: boolean }) => Promise<{ removedBytes: number, removedEntries: number }>
}

export interface SeedStartupOptions extends OperationOptions {
  /** Overrides `definition.auto` (`seedAuto`). */
  auto?: SeedAuto
  /** The caller reports a refused question itself (`refused` in the result): no log line. */
  quietRefusal?: boolean
}

export type SeedStartupResult
  = | { action: 'none' | 'skipped-not-empty' | 'hint', message?: string, refused?: boolean, summary?: string }
    | { action: 'seeded' | 'refreshed', result: SeedResult }
    | { action: 'failed', error: { code: string, message: string }, during: SeedStartupStep }

/** What failed at start: the decision (state, params, staleness), the full seed or the refresh. */
export type SeedStartupStep = 'check' | 'seed' | 'refresh'

type StartupDecision
  = | { kind: 'seed' }
    | { kind: 'ask' }
    | { kind: 'refresh' }
    | { kind: 'none' }
    | { kind: 'hint', message: string, summary: string }

export const SKIPPED_NOT_EMPTY_MESSAGE = 'seed skipped: database is not empty (run sidegres seed run --yes to replace)'

export type SeedRunningOperation = 'seed' | 'seed.refresh' | 'seed.reset' | 'seed.undo' | 'seed.verify'

export interface SeedRunningInfo {
  operation: SeedRunningOperation
  phase: string
  startedAt: string
}

export interface SeedServiceDeps {
  transfer: TransferService
  definition: SeedDefinition | null
  logger: Logger
  /** Directory relative seed paths and `after` resolve against. */
  configDir: string
  /** Asked before a full seed replaces a non-empty database. Default: refuse. */
  confirm?: SeedConfirm
  /** Wall clock for `seededAt` / `refreshedAt`. */
  clock?: () => Date
  /** Whether the config file changed since it was loaded (status). */
  configChanged?: () => Promise<boolean>
  /** Progress for operations called without their own `onProgress`. */
  onProgress?: ProgressCallback
  /** `CI` and `SIDEGRES_SEED_UPDATE_CHECK` switch the update check off; default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>
}

/** At most one release metadata request per source per day. */
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
/** A cached staleness answer is checked again after this long (the week can roll over while the server runs). */
export const STALE_RECHECK_MS = 60 * 1000

export function updateCheckEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return (env.CI ?? '') === '' && env.SIDEGRES_SEED_UPDATE_CHECK !== '0'
}

interface ParamSource {
  schema: ParamsSchema | undefined
  /** Declared keys; `null`: none declared (custom schema without `shape`), the schema alone validates. */
  keys: string[] | null
  /** Keys shown as `null` when unset (manifest params). */
  displayKeys: string[] | null
  refreshOn: string[]
}

interface ResolvedParams {
  params: ParamValues
  configValues: ParamValues
  overrides: ParamValues
}

/** Status of a configured seed on a home without data or seed state. */
export function notSeededStatus(definition: Pick<SeedDefinition, 'label' | 'sourceId'>): SeedStatus {
  return {
    configured: true,
    label: definition.label,
    sourceId: definition.sourceId,
    seeded: null,
    stale: null,
    paramsChanged: { refresh: [], full: [] },
    newerVersion: null,
    configChangedSinceStart: false,
    project: { snapshots: [], filesBytes: 0 },
    cache: { bytes: 0, limitBytes: 0, sources: 0 },
    running: 'idle',
    params: {},
  }
}

export function notConfigured(): SidegresError {
  return new SidegresError('SEED_NOT_CONFIGURED', 'No seed is configured; add seed to the config')
}

function notSeeded(): SidegresError {
  return new SidegresError('SEED_NOT_SEEDED', 'The database has not been seeded yet')
}

const DETACHED_REASON = 'the data was replaced outside the seed (import, snapshot restore or reset)'
const DETACHED_MESSAGE = `${DETACHED_REASON}; run sidegres seed or sidegres seed reset`

/** Refresh and verify need data the seed state describes. */
function assertAttached(state: SeedState): void {
  if (isDetached(state)) {
    throw new SidegresError('SEED_NOT_SEEDED', `Not seeded: ${DETACHED_MESSAGE}`, {
      details: { detached: true },
    })
  }
}

/** Refresh, reset and verify hooks of another source must not run on this data. */
function assertSameSource(definition: SeedDefinition, state: SeedState): void {
  if (state.sourceId === definition.sourceId)
    return
  throw new SidegresError('USAGE', `seed source changed (${state.label} → ${definition.label}); run sidegres seed to switch`, {
    details: { seeded: state.sourceId, configured: definition.sourceId },
  })
}

/** `schemaChanged`: `after` changed the schema during the seed, so an undefined object means the release is too old. */
function refreshFailed(thrown: unknown, schemaChanged: boolean): SidegresError {
  const error = adoptForeignError(thrown)
  if (error instanceof SidegresError && (error.code === 'ABORTED' || error.code.startsWith('SEED_')))
    return error
  if (schemaChanged && hasUndefinedObject(error))
    return schemaChangedError('Seed refresh failed', error, 'The data is unchanged.', { phase: 'refresh' })
  return new SidegresError('SEED_FAILED', `Seed refresh failed: ${errorMessage(error)}. The data is unchanged.`, {
    cause: error,
    details: { phase: 'refresh' },
  })
}

function dataPresentError(counts: LiveCounts, details: object): SidegresError {
  return new SidegresError('SEED_DATA_PRESENT', `The database has ${describeLiveData(counts)}; seeding replaces them`, {
    details: { tableCount: counts.tableCount, rowCount: counts.rowCount, ...details },
  })
}

function unknownParams(unknown: string[], keys: string[]): SidegresError {
  const known = keys.length === 0
    ? 'this seed has no params'
    : `known: ${keys.join(', ')}`
  return new SidegresError('SEED_PARAM_INVALID', `Unknown seed param${unknown.length > 1
    ? 's'
    : ''} ${unknown.join(', ')}; ${known}`, {
    details: {
      issues: unknown.map(key => ({ path: key, message: 'unknown param' })),
    },
  })
}

/** The refresh committed: an error reading its result must not offer to seed again (that would drop it). */
function refreshResultFailed(thrown: unknown): SidegresError {
  const error = adoptForeignError(thrown)
  if (error instanceof SidegresError && error.code === 'ABORTED')
    return error
  return new SidegresError('SEED_FAILED', `The refresh was applied, but its result could not be read: ${errorMessage(error)}`, {
    cause: error,
    details: { phase: 'refresh-result', applied: true },
  })
}

/** `@seed` already replaced the live data: an error must not claim the data is unchanged. */
function resetRefreshFailed(thrown: unknown): SidegresError {
  const error = adoptForeignError(thrown)
  if (error instanceof SidegresError && error.code === 'ABORTED') {
    return new SidegresError('ABORTED', '@seed was restored; the follow-up was stopped by server shutdown (data is @seed without refresh)', {
      cause: error,
      details: { phase: 'reset-refresh', restored: true },
    })
  }
  if (error instanceof SidegresError && error.code === 'SEED_FAILED' && refreshApplied.safeParse(error.details).success) {
    return new SidegresError('SEED_FAILED', `@seed was restored and the follow-up refresh was applied, but the seed state could not be saved: ${errorMessage(error.cause)}`, {
      cause: error,
      details: { phase: 'refresh-state', restored: true, applied: true },
    })
  }
  if (error instanceof SidegresError && error.code === 'SEED_SCHEMA_CHANGED' && error.cause !== undefined)
    return schemaChangedError('@seed was restored; the follow-up refresh failed (data is @seed without refresh)', error.cause, '', { phase: 'reset-refresh', restored: true })
  // `refreshFailed` wraps the hook error with "The data is unchanged".
  const cause = error instanceof SidegresError && error.code === 'SEED_FAILED' && error.cause !== undefined
    ? error.cause
    : error
  return new SidegresError('SEED_FAILED', `@seed was restored; the follow-up refresh failed (data is @seed without refresh): ${errorMessage(cause)}`, {
    cause: error,
    details: { phase: 'reset-refresh', restored: true },
  })
}

/**
 * The tag to resolve: `--tag`, else for a release source the version a confirmation resend expects, so the resend
 * resolves that exact (cached) release instead of looking up `latest` again.
 */
function versionToResolve(definition: SeedDefinition, options: SeedRunOptions): { version?: string } {
  const version = options.version ?? (definition.versioned === true
    ? options.expectVersion
    : undefined)
  return version === undefined
    ? {}
    : { version }
}

const shapeSchema = z.object({
  shape: z.record(z.string(), z.unknown()),
})
/** A Zod 4 object without a catchall (z.object strips, z.strictObject rejects); other schemas decide about extra keys themselves. */
const closedSchema = z.object({
  _zod: z.object({
    def: z.record(z.string(), z.unknown()).refine(def => def.type === 'object' && (def.catchall === undefined || isNever(def.catchall))),
  }),
})
const neverSchema = z.object({
  _zod: z.object({
    def: z.object({
      type: z.literal('never'),
    }),
  }),
})

function isNever(schema: unknown): boolean {
  return neverSchema.safeParse(schema).success
}

/** A zod-like object schema's `shape` keys, plus `paramValues`; `null` without a `shape`. */
function declaredKeys(definition: SeedDefinition): string[] | null {
  const shape = shapeSchema.safeParse(definition.params)
  if (!shape.success)
    return null
  return [
    ...new Set([
      ...Object.keys(shape.data.shape),
      ...Object.keys(definition.paramValues ?? {}),
    ]),
  ]
}

/** Keys the params schema itself declares: manifest params, or a custom schema's object shape; `null`: unknown. */
function configKeysOf(source: ParamSource): string[] | null {
  if (source.displayKeys !== null)
    return source.keys
  const shape = shapeSchema.safeParse(source.schema)
  // A catchall (z.looseObject, .catchall()) or Zod 3 (passthrough unknown here) may accept any key.
  if (!shape.success || !closedSchema.safeParse(source.schema).success)
    return null
  return Object.keys(shape.data.shape)
}

function paramSource(definition: SeedDefinition, manifest: ResolvedManifest | null | undefined): ParamSource {
  if (manifest !== null && manifest !== undefined) {
    return {
      schema: manifest.params,
      keys: manifest.paramKeys,
      displayKeys: manifest.paramKeys,
      refreshOn: manifest.refreshOn,
    }
  }
  return {
    schema: definition.params,
    keys: declaredKeys(definition),
    displayKeys: null,
    refreshOn: [
      ...(definition.refreshOn ?? []),
    ],
  }
}

function paramChanges(stored: ParamValues, next: ParamValues, source: ParamSource) {
  return classifyChanges(stored, next, source.refreshOn, { presence: source.displayKeys === null })
}

/** Every known param, `null` when unset. */
function displayParams(params: ParamValues, keys: string[] | null): ParamValues {
  const shown: ParamValues = {}
  for (const key of keys ?? [])
    shown[key] = null
  for (const [key, value] of Object.entries(params))
    shown[key] = value ?? null
  return shown
}

async function directorySize(path: string): Promise<number> {
  let entries
  try {
    entries = await readdir(path, { withFileTypes: true })
  }
  catch {
    return 0
  }
  let total = 0
  for (const entry of entries) {
    const child = join(path, entry.name)
    if (entry.isDirectory())
      total += await directorySize(child)
    else if (entry.isFile())
      total += (await stat(child).catch(() => null))?.size ?? 0
  }
  return total
}

/** Snapshot save/restore report their own sub-steps; a seed shows only its `snapshot` / `restore` phase. */
function withoutSubSteps(context: OperationContext): OperationContext {
  return {
    ...context,
    progress: () => {},
  }
}

/** Runs `fn` until it settles or the operation is cancelled; then the context's abort error wins and `fn` is abandoned. */
async function untilAborted<T>(context: Pick<OperationContext, 'signal' | 'checkAborted'>, fn: () => Promise<T>): Promise<T> {
  const { signal } = context
  context.checkAborted()
  let onAbort = () => {}
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      try {
        context.checkAborted()
      }
      catch (error) {
        reject(error)
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  const result = Promise.resolve().then(fn)
  try {
    return await Promise.race([result, aborted])
  }
  catch (error) {
    result.catch(() => {})
    context.checkAborted()
    throw error
  }
  finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** The seed lifecycle on top of `TransferService`, shared by CLI, control, API and UI. */
export class SeedService implements SeedOperations {
  private readonly transfer: TransferService
  private readonly definition: SeedDefinition | null
  private readonly logger: Logger
  private readonly configDir: string
  private readonly confirmSeed: SeedConfirm
  private readonly canConfirm: boolean
  private readonly clock: () => Date
  private readonly configChanged: () => Promise<boolean>
  private readonly onProgress: ProgressCallback | undefined
  private readonly env: Readonly<Record<string, string | undefined>>
  private closed = false
  private current: SeedRunningInfo | null = null
  /** `undefined` = not checked since the last change. */
  private staleCache: boolean | null | undefined
  /** Epoch ms of `staleCache`; the answer depends on the date, so it expires. */
  private staleCheckedAt = 0
  /** Epoch ms of the last failed check; a failing query is retried after `STALE_RECHECK_MS`, not on every poll. */
  private staleFailedAt: number | null = null
  private staleRecheck: Promise<unknown> | null = null
  /** Bumped by every seed operation and stored answer; a background re-check publishes only for the generation it started in. */
  private staleGeneration = 0
  private startupError: { code: string, message: string } | null = null
  /** The home manifest per seed state, so the polled summary parses it once. */
  private manifestMemo: { key: string, manifest: ResolvedManifest | null } | null = null

  constructor(deps: SeedServiceDeps) {
    this.transfer = deps.transfer
    this.definition = deps.definition
    this.logger = deps.logger
    this.configDir = deps.configDir
    this.confirmSeed = deps.confirm ?? (async () => false)
    this.canConfirm = deps.confirm !== undefined
    this.clock = deps.clock ?? (() => new Date())
    this.configChanged = deps.configChanged ?? (async () => false)
    this.onProgress = deps.onProgress
    this.env = deps.env ?? process.env
  }

  /** Rejects later operations; a running one (also a background staleness re-check) is aborted by the transfer service's `close()`. */
  async close(): Promise<void> {
    this.closed = true
  }

  get running(): SeedRunningInfo | null {
    return this.current
  }

  private get homeDir(): string {
    return this.transfer.home.homeDir
  }

  private get memory(): boolean {
    return this.transfer.home.dataDir === MEMORY_DATA_DIR
  }

  private configured(): SeedDefinition {
    if (this.closed)
      throw new SidegresError('ABORTED', 'The seed service is closed')
    if (this.definition === null)
      throw notConfigured()
    return this.definition
  }

  private configValues(definition: SeedDefinition): ParamValues {
    return { ...definition.paramValues }
  }

  /** Runs `fn` as a transfer operation (BUSY while another runs) and tracks the seed phase for status. */
  private scoped<T>(operation: SeedRunningOperation, options: OperationOptions, fn: (context: OperationContext, withLock: WithLock) => Promise<T>): Promise<T> {
    const onProgress = options.onProgress ?? this.onProgress
    const scopedOptions = onProgress === undefined
      ? options
      : { ...options, onProgress }
    this.staleGeneration++
    return this.transfer.runScoped(operation, scopedOptions, async (context, withLock) => {
      const info: SeedRunningInfo = {
        operation,
        phase: 'start',
        startedAt: this.clock().toISOString(),
      }
      this.current = info
      const tracked: OperationContext = {
        ...context,
        progress: (phase, done, total, detail) => {
          info.phase = phase
          context.progress(phase, done, total, detail)
        },
      }
      try {
        return await fn(tracked, withLock)
      }
      finally {
        if (this.current === info)
          this.current = null
      }
    })
  }

  /**
   * Overrides lifecycle: stored overrides still in force, minus keys the schema no longer knows (logged), plus new
   * ones (later wins). New unknown keys fail.
   */
  private async resolveParamsFor(definition: SeedDefinition, source: ParamSource, state: SeedState | null, incoming: Record<string, unknown> | undefined): Promise<ResolvedParams> {
    const configValues = this.configValues(definition)
    const effective = effectiveParams({ state, configValues })
    const kept: ParamValues = {}
    for (const [key, value] of Object.entries(effective.overrides)) {
      if (source.keys !== null && !source.keys.includes(key)) {
        this.logger.info(`seed: dropping the override for ${key}; the seed no longer has this param`)
        continue
      }
      kept[key] = value
    }
    const fresh: ParamValues = {}
    const unknown: string[] = []
    for (const [key, value] of Object.entries(incoming ?? {})) {
      if (source.keys !== null && !source.keys.includes(key)) {
        unknown.push(key)
        continue
      }
      fresh[key] = value
    }
    // Config keys count as declared for `--set`; checked here against the schema itself, or a typo is silently stripped.
    const schemaKeys = configKeysOf(source)
    for (const key of Object.keys(configValues)) {
      if (schemaKeys !== null && !schemaKeys.includes(key))
        unknown.push(key)
    }
    if (unknown.length > 0)
      throw unknownParams(unknown, schemaKeys ?? source.keys ?? [])
    // The seed state stores the raw maps too: fail before any build or refresh, not after it.
    assertStorable(configValues)
    const overrides = assertStorable(mergeOverrides(kept, fresh))
    const params = await resolveParams({ schema: source.schema, configValues: effective.configValues, overrides })
    return { params, configValues, overrides }
  }

  private async home(state: SeedState): Promise<{ home: SeedHome, manifest: ResolvedManifest | null }> {
    const home: SeedHome = {
      filesDir: seedFilesDir(this.homeDir),
      state,
    }
    return { home, manifest: await loadHomeManifest(home) }
  }

  private liveContext(context: OperationContext, home: SeedHome, params: ParamValues, db: SeedDb, signal: AbortSignal): SeedContext<unknown> {
    return {
      dir: home.filesDir,
      home: structuredClone(home),
      params: structuredClone(params),
      db,
      signal,
      progress: context.progress,
      logger: this.logger,
    }
  }

  private liveDbOptions(context: OperationContext, home: SeedHome): Omit<LiveDbOptions, 'mode'> {
    return {
      database: this.transfer.database,
      context,
      dir: home.filesDir,
      logger: this.logger,
    }
  }

  private async liveCounts(): Promise<{ tableCount: number, rowCount: number }> {
    return this.transfer.database.withInstance(async pglite => ({
      tableCount: await countTables(pglite),
      rowCount: await countRows(pglite),
    }))
  }

  /** Display counts for consent, only when the database is not empty; `null` when it is. */
  private async presentData(): Promise<LiveCounts | null> {
    return this.transfer.database.withInstance(async (pglite) => {
      if (!await hasUserObjects(pglite))
        return null
      return { tableCount: await countTables(pglite), rowCount: await countRows(pglite) }
    })
  }

  /** Stops waiting for `ask` or `seedConfirm` when the operation is cancelled. */
  private async askConfirm(info: SeedConfirmInfo, context: OperationContext, ask: SeedRunOptions['ask']): Promise<boolean> {
    return untilAborted(context, () => ask === undefined
      ? this.confirmSeed(info, context.signal)
      : ask(info))
  }

  private verifyEnabled(definition: SeedDefinition, resolved: ResolvedSeed, requested: boolean | undefined): boolean {
    if (requested === false)
      return false
    const available = resolved.manifest !== undefined
      ? resolved.manifest.files.verify !== null
      : definition.verify !== undefined
    return available && (definition.verifyOnSeed ?? true)
  }

  async run(options: SeedRunOptions = {}): Promise<SeedResult> {
    const definition = this.configured()
    if (options.version !== undefined && definition.versioned !== true)
      throw new SidegresError('USAGE', 'this seed has no versions; --tag needs a release source')
    return this.scoped('seed', options, async (context, withLock) => {
      assertReplacementAvailable(this.transfer.database, 'SEED_FAILED')
      const canAsk = options.ask !== undefined || (options.prompt !== false && this.canConfirm)
      // No one can approve: refuse before the source is resolved (no download); the version is not known yet.
      if (options.confirm !== true && options.confirmLater !== true && !canAsk) {
        const counts = await withLock(() => this.presentData())
        if (counts !== null)
          throw dataPresentError(counts, { label: definition.label, memory: this.memory })
      }
      context.progress('resolve')
      // A custom resolver may ignore the signal: stop waiting for it on abort.
      const resolved = await untilAborted(context, () => runHook(definition, 'resolve', context.signal, signal => definition.resolve({
        offline: false,
        signal,
        progress: context.progress,
        logger: this.logger,
        configDir: this.configDir,
        ...versionToResolve(definition, options),
      }))).catch((error: unknown) => {
        // A source may surface the abort as its own error (fetch `AbortError`).
        context.checkAborted()
        throw error
      })
      context.checkAborted()
      if (options.expectVersion !== undefined && resolved.version !== options.expectVersion) {
        throw new SidegresError('SEED_VERSION_MISMATCH', `${definition.label} resolved ${resolved.version || 'no version'}, not the requested ${options.expectVersion}`, {
          details: { expected: options.expectVersion, resolved: resolved.version },
        })
      }
      const state = await readSeedState(this.homeDir, this.logger)
      const source = paramSource(definition, resolved.manifest)
      const { params, configValues, overrides } = await untilAborted(context, async () => {
        const resolvedParams = await this.resolveParamsFor(definition, source, state, options.params)
        return options.keepFullParams === true && state !== null
          ? this.keepFullChanges(state, resolvedParams, source, true)
          : resolvedParams
      })
      // Before the build: the state written after the swap must not fail on these values.
      const hash = paramsHash(params)
      if (resolved.manifest !== undefined) {
        assertRequirements(resolved.manifest, {
          pgMajor: Number(PG_MAJOR),
          extensions: this.transfer.options.extensions,
        })
      }

      const dataPresent = (counts: LiveCounts) => {
        const info: SeedConfirmInfo = {
          tableCount: counts.tableCount,
          rowCount: counts.rowCount,
          label: definition.label,
          version: resolved.version,
          memory: this.memory,
        }
        return {
          info,
          error: dataPresentError(counts, info),
        }
      }
      let replaceApproved = options.confirm === true
      const before = replaceApproved
        ? null
        : await withLock(() => this.presentData())
      if (before !== null) {
        const { info, error } = dataPresent(before)
        if (!canAsk || !await this.askConfirm(info, context, options.ask))
          throw error
        replaceApproved = true
      }

      // Take the refresh, verify and manifest files now: after the swap the source is not read again.
      const staged = await stageSeedFiles(this.homeDir, resolved.dir, resolved.manifest?.files ?? {})
      const after = definition.after
      let afterLines = 0
      const { onAfterLine, onAfterEnd } = options
      const published = await this.buildAndPublish(staged, async () => {
        const { built, afterDurationMs, afterChangedSchema, verify } = await buildSeed(this.transfer, context, {
          definition,
          resolved,
          params,
          ...(after === undefined
            ? {}
            : {
                runAfter: (url: string) => {
                  // The command starts now (the staged server is up): the TUI names and times its after log from here.
                  // CLI progress lines stay as they were.
                  if (onAfterLine !== undefined)
                    context.progress('after', 0, undefined, afterCommand(after))
                  return runAfter({
                    after,
                    url,
                    dir: resolved.dir,
                    cwd: this.configDir,
                    params,
                    signal: context.signal,
                    ...(definition.afterTimeoutMs === undefined
                      ? {}
                      : { timeoutMs: definition.afterTimeoutMs }),
                    logger: this.logger,
                    onTick: elapsedMs => context.progress('after', Math.round(elapsedMs / 1000)),
                    onLine: (line, stream) => {
                      afterLines++
                      if (onAfterLine === undefined)
                        this.logger.debug(`after: ${escapeControl(line)}`)
                      else
                        onAfterLine(line, stream)
                    },
                  }).then((durationMs) => {
                    try {
                      onAfterEnd?.(durationMs)
                    }
                    catch (error) {
                      // A display callback: the built seed stays good.
                      this.logger.debug('after: end consumer failed:', error)
                    }
                    return durationMs
                  })
                },
              }),
          ...(this.verifyEnabled(definition, resolved, options.verify)
            ? {
                verify: (db: SeedDb) => this.stagedVerify(definition, resolved, params, db, context),
              }
            : {}),
        })

        const out: { written: SeedState | null } = { written: null }
        const { preSeedSnapshot, seedSnapshot } = await this.publish(context, withLock, built, async () => {
          // Data appeared during the unlocked build: replacing it needs consent too.
          if (!replaceApproved) {
            const counts = await this.presentData()
            if (counts !== null)
              throw dataPresent(counts).error
          }
        }, async () => {
          const files = await staged.commit()
          const now = this.clock().toISOString()
          const written: SeedState = {
            schemaVersion: 1,
            sourceId: definition.sourceId,
            label: definition.label,
            version: resolved.version,
            manifestSha256: resolved.manifestSha256,
            params,
            configParams: configValues,
            overrides,
            paramsHash: hash,
            seedParams: params,
            buildKey: null,
            seededAt: now,
            refreshedAt: null,
            files,
            stale: { query: resolved.manifest?.staleQuery ?? null },
            afterDurationMs,
            afterChangedSchema,
            live: true,
          }
          await writeSeedState(this.homeDir, written)
          out.written = written
        })
        return {
          built,
          afterDurationMs,
          afterChangedSchema,
          verify,
          preSeedSnapshot,
          seedSnapshot,
          written: out.written,
        }
      })
      const { built, afterDurationMs, afterChangedSchema, verify, preSeedSnapshot, seedSnapshot } = published
      const seededState: SeedState | null = published.written
      // Status and the start screen show this cached value; they never query.
      this.rememberStale(seededState === null
        ? undefined
        : await withLock(() => this.staleLocked(context, definition, seededState)).catch(() => undefined))
      this.startupError = null
      return {
        operation: 'seed',
        label: definition.label,
        version: resolved.version,
        tableCount: built.tableCount,
        rowCount: built.rowCount,
        after: after === undefined
          ? null
          : afterLabel(after),
        afterDurationMs,
        afterLines,
        afterChangedSchema,
        verify,
        params: displayParams(params, source.displayKeys),
        seedSnapshot,
        preSeedSnapshot,
        fromCache: resolved.fromCache,
        durationMs: context.elapsedMs(),
      }
    })
  }

  /** Staged seed files are removed when the build or the publish fails; after a commit that is a no-op. */
  private async buildAndPublish<T>(staged: StagedSeedFiles, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    }
    finally {
      await staged.discard().catch(() => {})
    }
  }

  private stagedVerify(definition: SeedDefinition, resolved: ResolvedSeed, params: ParamValues, db: SeedDb, context: OperationContext): Promise<VerifyRow[]> {
    if (definition.verify === undefined)
      return Promise.resolve([])
    const verify = definition.verify.bind(definition)
    return runHook(definition, 'verify', context.signal, signal => verify({
      dir: resolved.dir,
      resolved,
      params: structuredClone(params),
      db,
      signal,
      progress: context.progress,
      logger: this.logger,
    }))
  }

  /**
   * One lock window: consent check when the database is not empty, the complete next `@pre-seed` (non-empty, staged under its
   * own name), swap, then `@pre-seed`, `@seed`, files and state (`writeState` copies files first). The old `@pre-seed`
   * stays until the swap commits; after that the caller's abort no longer counts (server shutdown still does).
   */
  private async publish(context: OperationContext, withLock: WithLock, built: BuiltDatabase, assertReplaceable: () => Promise<void>, writeState: () => Promise<void>): Promise<{ preSeedSnapshot: boolean, seedSnapshot: boolean }> {
    let swapped = false
    // This attempt's own staged snapshot; removed when the seed fails before its swap commits.
    let pendingPreSeed: string | null = null
    try {
      return await withLock(async () => {
        const present = await this.transfer.database.withInstance(hasUserObjects)
        if (present)
          await assertReplaceable()
        if (!this.memory && present) {
          context.progress('snapshot', undefined, undefined, PRE_SEED_SNAPSHOT)
          pendingPreSeed = stagedPreSeedName()
          await saveSnapshot(this.transfer, withoutSubSteps(context), pendingPreSeed, { origin: 'seed', force: true })
        }
        context.checkAborted()
        swapped = true
        await this.transfer.replaceDatabase(context, built, { failureCode: 'SEED_FAILED' })
        const committed = this.transfer.uncancellable(context)
        const staged = pendingPreSeed
        pendingPreSeed = null
        const preSeedSnapshot = !this.memory && await this.publishPreSeed(staged)
        let seedSnapshot = false
        if (!this.memory) {
          committed.progress('snapshot', undefined, undefined, SEED_SNAPSHOT)
          try {
            await saveSnapshot(this.transfer, withoutSubSteps(committed), SEED_SNAPSHOT, { origin: 'seed', force: true })
            seedSnapshot = true
          }
          catch (error) {
            this.logger.warn(`seed: saving ${SEED_SNAPSHOT} failed (seed reset will not be available): ${errorMessage(error)}`)
            await deleteSnapshot(this.homeDir, SEED_SNAPSHOT).catch((deleteError: unknown) => {
              this.logger.warn(`seed: could not remove the outdated ${SEED_SNAPSHOT}: ${errorMessage(deleteError)}`)
            })
          }
        }
        await writeState()
        return { preSeedSnapshot, seedSnapshot }
      })
    }
    catch (error) {
      if (pendingPreSeed !== null)
        await deleteSnapshot(this.homeDir, pendingPreSeed).catch(() => {})
      if (!swapped && built.kind === 'memory')
        await built.instance.pglite.close().catch(() => {})
      if (!swapped && built.kind === 'directory') {
        await discardSwap(this.transfer.home.dataDir).catch((discardError: unknown) => {
          this.logger.warn(`seed: could not discard the staged database: ${errorMessage(discardError)}`)
        })
      }
      throw error
    }
  }

  /**
   * After the swap: the staged snapshot replaces `@pre-seed`. Without one, an older `@pre-seed` would make undo restore
   * data this seed did not replace. A failed rename keeps the staged snapshot for `snapshot restore`.
   */
  private async publishPreSeed(staged: string | null): Promise<boolean> {
    if (staged !== null) {
      try {
        await renameSnapshot(this.homeDir, staged, PRE_SEED_SNAPSHOT, message => this.logger.warn(`seed: ${message}`))
        return true
      }
      catch (error) {
        this.logger.warn(`seed: replacing ${PRE_SEED_SNAPSHOT} failed (seed undo will not be available); the replaced data is kept as ${staged}, restore it with sidegres snapshot restore ${staged}: ${errorMessage(error)}`)
      }
    }
    await deleteSnapshot(this.homeDir, PRE_SEED_SNAPSHOT).catch((error: unknown) => {
      this.logger.warn(`seed: could not remove the outdated ${PRE_SEED_SNAPSHOT}: ${errorMessage(error)}`)
    })
    return false
  }

  /**
   * Refresh params: full-seed keys keep their seeded raw inputs, then the whole combination is validated again. A full-seed
   * output that still differs (a changed schema default) needs a seed, not a refresh.
   */
  private async keepFullChanges(state: SeedState, resolved: ResolvedParams, source: ParamSource, quiet = false): Promise<ResolvedParams> {
    const { full } = paramChanges(state.params, resolved.params, source)
    if (full.length === 0)
      return resolved
    const restore = (target: ParamValues, stored: ParamValues, key: string) => {
      if (Object.hasOwn(stored, key))
        target[key] = stored[key]
      else
        delete target[key]
    }
    const configValues = { ...resolved.configValues }
    const overrides = { ...resolved.overrides }
    for (const key of full) {
      restore(configValues, state.configParams, key)
      restore(overrides, state.overrides, key)
    }
    const params = await resolveParams({ schema: source.schema, configValues, overrides })
    const drifted = paramChanges(state.params, params, source).full
    if (drifted.length > 0) {
      throw new SidegresError('SEED_PARAM_INVALID', `${drifted.join(', ')} would change from the seeded value; run sidegres seed to apply ${drifted.length > 1
        ? 'them'
        : 'it'}`, {
        details: {
          issues: drifted.map(key => ({ path: key, message: 'differs from the seeded value; needs sidegres seed' })),
        },
      })
    }
    if (!quiet)
      this.logger.info(`seed params changed (${full.join(', ')}); run sidegres seed to apply`)
    return { params, configValues, overrides }
  }

  /** The params a refresh applies. Supplied keys outside `refreshOn` are refused, even with an unchanged value. */
  private async refreshParams(definition: SeedDefinition, source: ParamSource, state: SeedState, incoming: Record<string, unknown> | undefined, quiet = false): Promise<ResolvedParams> {
    const nonRefresh = Object.keys(incoming ?? {}).filter(key => !source.refreshOn.includes(key) && (source.keys === null || source.keys.includes(key)))
    if (nonRefresh.length > 0) {
      throw new SidegresError('SEED_PARAM_INVALID', `${nonRefresh.join(', ')} cannot change with a refresh; run sidegres seed to apply ${nonRefresh.length > 1
        ? 'them'
        : 'it'}`, {
        details: {
          issues: nonRefresh.map(key => ({ path: key, message: 'not a refresh param' })),
        },
      })
    }
    return this.keepFullChanges(state, await this.resolveParamsFor(definition, source, state, incoming), source, quiet)
  }

  /** Refresh on the live database; caller holds the lock. */
  private async refreshLocked(context: OperationContext, definition: SeedDefinition, state: SeedState, incoming: Record<string, unknown> | undefined): Promise<void> {
    assertSameSource(definition, state)
    const { home, manifest } = await this.home(state)
    const available = manifest !== null
      ? manifest.files.refresh !== null && state.files.refresh !== null
      : definition.refresh !== undefined
    if (!available || definition.refresh === undefined)
      throw new SidegresError('SEED_NO_REFRESH', `Seed ${definition.label} has no refresh step`)
    const refresh = definition.refresh.bind(definition)
    const { params, configValues, overrides } = await untilAborted(context, () => this.refreshParams(definition, paramSource(definition, manifest), state, incoming))
    context.progress('refresh')
    try {
      await inLiveTransaction(this.liveDbOptions(context, home), db => runHook(definition, 'refresh', context.signal, signal => refresh(this.liveContext(context, home, params, db, signal))))
    }
    catch (error) {
      // A hook may surface the abort as its own error (`signal.throwIfAborted()`).
      context.checkAborted()
      throw refreshFailed(error, state.afterChangedSchema === true)
    }
    const next: SeedState = {
      ...state,
      params,
      configParams: configValues,
      overrides,
      paramsHash: paramsHash(params),
      refreshedAt: this.clock().toISOString(),
    }
    try {
      await writeSeedState(this.homeDir, next)
    }
    catch (error) {
      this.rememberStale(undefined)
      throw new SidegresError('SEED_FAILED', `The refresh was applied, but the seed state could not be saved: ${errorMessage(error)}`, {
        cause: error,
        details: { phase: 'refresh-state', applied: true },
      })
    }
    this.startupError = null
    this.rememberStale(await this.staleLocked(context, definition, next).catch(() => undefined))
  }

  private async staleLocked(context: OperationContext, definition: SeedDefinition, state: SeedState): Promise<boolean | null> {
    if (definition.isStale === undefined)
      return null
    const isStale = definition.isStale.bind(definition)
    const { home, manifest } = await this.home(state)
    // What a refresh would apply; a full-seed change it cannot apply leaves the seeded values.
    const params = await untilAborted(context, () => this.refreshParams(definition, paramSource(definition, manifest), state, undefined, true))
      .then(resolved => resolved.params, (error: unknown) => {
        if (error instanceof SidegresError && error.code === 'SEED_PARAM_INVALID')
          return state.params
        throw error
      })
    const stale: unknown = await withReadOnlyDb(this.liveDbOptions(context, home), db => runHook(definition, 'isStale', context.signal, signal => isStale(this.liveContext(context, home, params, db, signal))))
    // A JavaScript hook may return anything; status sends only boolean | null.
    if (typeof stale !== 'boolean' && stale !== null)
      throw new SidegresError('SEED_FAILED', `isStale must return a boolean or null, got ${typeof stale}`)
    return stale
  }

  private refreshAvailable(definition: SeedDefinition, state: SeedState, manifest: ResolvedManifest | null): boolean {
    if (definition.refresh === undefined)
      return false
    return manifest === null || (manifest.files.refresh !== null && state.files.refresh !== null)
  }

  /** The startup decision on the live database; caller holds the lock. Hints are returned, not logged. */
  private async decideStartup(context: OperationContext, definition: SeedDefinition, auto: Exclude<SeedAuto, false>): Promise<StartupDecision> {
    // Presence only: row counts scan every table, and the listener waits for this decision.
    if (!await this.transfer.database.withInstance(hasUserObjects))
      return { kind: 'seed' }
    const state = await readSeedState(this.homeDir, this.logger)
    if (state === null)
      return { kind: 'ask' }
    // Hints are logged as they are: release text is escaped here.
    // `summary` is the message without the CLI command (the TUI points to its seed menu instead).
    const hint = (summary: string, next: string): StartupDecision => ({ kind: 'hint', message: `${summary}; ${next}`, summary })
    if (isDetached(state))
      return hint(`seed skipped: ${DETACHED_REASON}`, 'run sidegres seed or sidegres seed reset')
    if (state.sourceId !== definition.sourceId)
      return hint(`seed source changed (${escapeControl(state.label)} → ${escapeControl(definition.label)})`, 'run sidegres seed to switch')
    if (definition.pinnedVersion !== undefined && definition.pinnedVersion !== state.version)
      return hint(`seed version changed (${escapeControl(state.version)} → ${escapeControl(definition.pinnedVersion)})`, 'run sidegres seed to switch')
    const { manifest } = await this.home(state)
    const source = paramSource(definition, manifest)
    const { params, configValues, overrides } = await untilAborted(context, () => this.resolveParamsFor(definition, source, state, undefined))
    const changes = paramChanges(state.params, params, source)
    if (changes.full.length > 0)
      return hint(`seed params changed (${escapeControl(changes.full.join(', '))})`, 'run sidegres seed to apply')
    // A config change can retire an override without changing the data; store it, or a later revert brings it back.
    if (changes.refresh.length === 0 && (!isDeepStrictEqual(configValues, state.configParams) || !isDeepStrictEqual(overrides, state.overrides)))
      await writeSeedState(this.homeDir, { ...state, configParams: configValues, overrides })
    if (auto !== 'refresh' || !this.refreshAvailable(definition, state, manifest))
      return { kind: 'none' }
    if (changes.refresh.length > 0)
      return { kind: 'refresh' }
    const stale = await this.staleLocked(context, definition, state).catch((error: unknown) => {
      context.checkAborted()
      this.logger.warn(`seed: staleness check failed: ${escapeControl(errorMessage(error))}`)
      return undefined
    })
    this.rememberStale(stale)
    return stale === true
      ? { kind: 'refresh' }
      : { kind: 'none' }
  }

  /** The automatic action at start. Never rejects for seed errors (`failed`); `ABORTED` propagates. Hints are returned, not logged. */
  async startup(options: SeedStartupOptions = {}): Promise<SeedStartupResult> {
    if (this.closed)
      throw new SidegresError('ABORTED', 'The seed service is closed')
    const definition = this.definition
    const auto = options.auto ?? definition?.auto ?? false
    if (definition === null || auto === false)
      return { action: 'none' }
    const { auto: _auto, quietRefusal = false, ...operation } = options
    let during: SeedStartupStep = 'check'
    try {
      const decision = await this.transfer.run('seed.startup', operation, context => this.decideStartup(context, definition, auto))
      switch (decision.kind) {
        case 'none':
          return { action: 'none' }
        case 'hint':
          return { action: 'hint', message: decision.message, summary: decision.summary }
        case 'seed':
          during = 'seed'
          return await this.seedUnlessRefused(operation, quietRefusal)
        case 'refresh':
          during = 'refresh'
          return { action: 'refreshed', result: await this.refresh(operation) }
        case 'ask':
          during = 'seed'
          return this.canConfirm
            ? await this.seedUnlessRefused(operation, quietRefusal)
            : this.skipped('warn')
      }
    }
    catch (thrown) {
      const error = adoptForeignError(thrown)
      if (error instanceof SidegresError && error.code === 'ABORTED')
        throw error
      const code = error instanceof SidegresError
        ? error.code
        : 'SEED_FAILED'
      const message = errorMessage(error)
      // Release text can reach the message (manifest names); the result keeps it raw.
      this.logger.error(`seed failed at start (${code}): ${escapeControl(message)}`)
      for (const line of afterOutputTail(error))
        this.logger.error(`after: ${escapeControl(line)}`)
      this.startupError = { code, message }
      return {
        action: 'failed',
        error: { code, message },
        during,
      }
    }
  }

  private skipped(level: 'info' | 'warn', refused = false, quiet = false): SeedStartupResult {
    if (!(refused && quiet))
      this.logger[level](SKIPPED_NOT_EMPTY_MESSAGE)
    return refused
      ? { action: 'skipped-not-empty', message: SKIPPED_NOT_EMPTY_MESSAGE, refused: true }
      : { action: 'skipped-not-empty', message: SKIPPED_NOT_EMPTY_MESSAGE }
  }

  /** Data present (or appeared after the decision); only a `seedConfirm` that says yes replaces it. */
  private async seedUnlessRefused(options: OperationOptions, quiet: boolean): Promise<SeedStartupResult> {
    try {
      return { action: 'seeded', result: await this.run(options) }
    }
    catch (error) {
      if (error instanceof SidegresError && error.code === 'SEED_DATA_PRESENT') {
        return this.canConfirm
          ? this.skipped('info', true, quiet)
          : this.skipped('warn')
      }
      throw error
    }
  }

  private async liveResult(operation: SeedResult['operation'], definition: SeedDefinition, state: SeedState | null, context: OperationContext): Promise<SeedResult> {
    const counts = await this.liveCounts()
    const keys = state === null
      ? null
      : (await this.home(state).catch(() => null))?.manifest?.paramKeys ?? null
    return {
      operation,
      label: definition.label,
      version: state?.version ?? '',
      ...counts,
      after: null,
      afterDurationMs: null,
      afterLines: 0,
      afterChangedSchema: false,
      verify: null,
      params: displayParams(state?.params ?? {}, keys),
      seedSnapshot: false,
      preSeedSnapshot: false,
      fromCache: false,
      durationMs: context.elapsedMs(),
    }
  }

  async refresh(options: SeedRefreshOptions = {}): Promise<SeedResult> {
    const definition = this.configured()
    return this.scoped('seed.refresh', options, (context, withLock) => withLock(async () => {
      const state = await readSeedState(this.homeDir, this.logger)
      if (state === null)
        throw notSeeded()
      assertAttached(state)
      await this.refreshLocked(context, definition, state, options.params)
      try {
        return await this.liveResult('seed.refresh', definition, await readSeedState(this.homeDir, this.logger), context)
      }
      catch (thrown) {
        throw refreshResultFailed(thrown)
      }
    }))
  }

  async reset(options: SeedResetOptions = {}): Promise<SeedResult> {
    const definition = this.configured()
    if (this.memory) {
      const state = await readSeedState(this.homeDir, this.logger)
      if (state === null)
        throw notSeeded()
      assertSameSource(definition, state)
      // The seeded release again (from the cache), not whatever `latest` is now.
      const result = await this.run({
        ...options,
        confirm: true,
        ...(definition.versioned === true
          ? { version: state.version }
          : {}),
      })
      return { ...result, operation: 'seed.reset' }
    }
    return this.scoped('seed.reset', options, (context, withLock) => withLock(async () => {
      const state = await readSeedState(this.homeDir, this.logger)
      if (state === null)
        throw notSeeded()
      assertSameSource(definition, state)
      context.progress('restore', undefined, undefined, SEED_SNAPSHOT)
      await restoreSnapshot(this.transfer, withoutSubSteps(context), SEED_SNAPSHOT, 'reset')
      // `@seed` replaced the live data: the caller's abort no longer counts.
      const committed = this.transfer.uncancellable(context)
      const hooks = this.transfer.closeOnly(context)
      this.rememberStale(undefined)
      const restored = await this.restoreSeedParams(state)
      const stale = await this.staleLocked(hooks, definition, restored).catch((error: unknown) => {
        if (hooks.signal.aborted)
          throw resetRefreshFailed(error)
        this.logger.warn(`seed: staleness check after reset failed: ${escapeControl(errorMessage(error))}`)
        return undefined
      })
      if (stale === true && this.refreshAvailable(definition, restored, (await this.home(restored)).manifest)) {
        await this.refreshLocked(hooks, definition, restored, undefined).catch((error: unknown) => {
          const failed = resetRefreshFailed(error)
          // An applied refresh leaves the staleness open; a failed one leaves @seed stale.
          if (!refreshApplied.safeParse(failed.details).success)
            this.rememberStale(true)
          throw failed
        })
      }
      else {
        this.rememberStale(stale)
      }
      this.startupError = null
      return this.liveResult('seed.reset', definition, await readSeedState(this.homeDir, this.logger), committed)
    }))
  }

  /** After restoring `@seed`: attached again, with the params it was taken with, no refresh. Overrides stay. Older state files keep theirs. */
  private async restoreSeedParams(state: SeedState): Promise<SeedState> {
    const restored: SeedState = state.seedParams === undefined
      ? { ...state, live: true }
      : {
          ...state,
          params: state.seedParams,
          paramsHash: paramsHash(state.seedParams),
          refreshedAt: null,
          live: true,
        }
    await writeSeedState(this.homeDir, restored)
    return restored
  }

  async undo(options: OperationOptions = {}): Promise<SeedResult> {
    const definition = this.configured()
    return this.scoped('seed.undo', options, (context, withLock) => withLock(async () => {
      context.progress('restore', undefined, undefined, PRE_SEED_SNAPSHOT)
      await restoreSnapshot(this.transfer, withoutSubSteps(context), PRE_SEED_SNAPSHOT, 'reset')
      await removeSeedState(this.homeDir)
      await deleteSnapshot(this.homeDir, SEED_SNAPSHOT)
      this.rememberStale(undefined)
      this.startupError = null
      // The restored data did not come from the seed: no version, no params.
      return this.liveResult('seed.undo', definition, null, context)
    }))
  }

  async verify(options: OperationOptions = {}): Promise<SeedVerifyResult> {
    const definition = this.configured()
    return this.scoped('seed.verify', options, (context, withLock) => withLock(async () => {
      const state = await readSeedState(this.homeDir, this.logger)
      if (state === null)
        throw notSeeded()
      assertAttached(state)
      assertSameSource(definition, state)
      const { home, manifest } = await this.home(state)
      const available = manifest !== null
        ? state.files.verify !== null
        : definition.verify !== undefined
      if (!available || definition.verify === undefined)
        throw new SidegresError('SEED_NO_VERIFY', `Seed ${definition.label} has no verify step`)
      const verify = definition.verify.bind(definition)
      context.progress('checks')
      // The values the live data was built with; pending config changes show in status.
      const rows = parseVerifyRows(await withReadOnlyDb(this.liveDbOptions(context, home), db => runHook(definition, 'verify', context.signal, signal => verify(this.liveContext(context, home, state.params, db, signal)))).catch((error: unknown) => {
        // An SQL error (e.g. a column renamed by later migrations) is a verify failure, not an internal error.
        if (error instanceof SidegresError)
          throw error
        if (state.afterChangedSchema === true && hasUndefinedObject(error) && !context.signal.aborted)
          throw schemaChangedError('Seed verify failed', error, '', { phase: 'verify' })
        throw seedFailed(context.signal, 'verify', error)
      }))
      return {
        total: rows.length,
        failed: rows.filter(row => !row.ok),
      }
    }))
  }

  private rememberStale(stale: boolean | null | undefined) {
    this.staleGeneration++
    this.staleCache = stale
    this.staleCheckedAt = this.clock().getTime()
    this.staleFailedAt = null
  }

  /** Keeps the old answer. */
  private staleCheckFailed(error: unknown) {
    this.staleFailedAt = this.clock().getTime()
    this.logger.debug(`seed: staleness check skipped: ${escapeControl(errorMessage(error))}`)
  }

  /** No check is due: the answer is recent, or the last check failed recently. */
  private staleFresh(): boolean {
    const now = this.clock().getTime()
    if (this.staleFailedAt !== null && now - this.staleFailedAt < STALE_RECHECK_MS)
      return true
    return this.staleCache !== undefined && now - this.staleCheckedAt < STALE_RECHECK_MS
  }

  /** Under the lock: the answer for `state`, `undefined` when the seed state changed since it was read. */
  private async staleIfUnchanged(context: OperationContext, definition: SeedDefinition, state: SeedState): Promise<boolean | null | undefined> {
    if (!isDeepStrictEqual(await readSeedState(this.homeDir, this.logger), state))
      return undefined
    return this.staleLocked(context, definition, state)
  }

  private async cachedStale(definition: SeedDefinition, state: SeedState, signal: AbortSignal): Promise<boolean | null> {
    if (this.staleFresh())
      return this.staleCache ?? null
    if (this.transfer.busy)
      return this.staleCache ?? null
    try {
      const stale = await this.transfer.run('seed.status', { signal }, context => this.staleIfUnchanged(context, definition, state))
      if (stale === undefined)
        return this.staleCache ?? null
      this.rememberStale(stale)
      return stale
    }
    catch (error) {
      this.staleCheckFailed(error)
      return this.staleCache ?? null
    }
  }

  /**
   * The polled summary never queries: an expired answer is checked again in the background for the next poll. The check
   * never blocks an operation (one that starts aborts it) and its answer counts only for the unchanged state it checked.
   */
  private recheckStale(definition: SeedDefinition, state: SeedState) {
    if (this.closed || this.staleRecheck !== null || this.staleFresh())
      return
    const generation = this.staleGeneration
    const check = this.transfer.runBackground(async (context) => {
      const stale = await this.staleIfUnchanged(context, definition, state)
      context.checkAborted()
      return stale
    })
    if (check === null)
      return
    this.staleRecheck = check.then((stale) => {
      if (stale !== undefined && generation === this.staleGeneration)
        this.rememberStale(stale)
    }, (error: unknown) => {
      // An operation that started meanwhile aborts the check and stores its own answer.
      if (generation === this.staleGeneration)
        this.staleCheckFailed(error)
      else
        this.logger.debug(`seed: staleness check skipped: ${escapeControl(errorMessage(error))}`)
    }).finally(() => {
      this.staleRecheck = null
    })
  }

  private async paramsChanged(definition: SeedDefinition, state: SeedState, signal: AbortSignal): Promise<SeedStatus['paramsChanged']> {
    try {
      const { manifest } = await this.home(state)
      const source = paramSource(definition, manifest)
      const checkAborted = () => {
        if (signal.aborted)
          throw new SidegresError('ABORTED', 'seed status was cancelled')
      }
      const { params } = await untilAborted({ signal, checkAborted }, () => this.resolveParamsFor(definition, source, state, undefined))
      return paramChanges(state.params, params, source)
    }
    catch (error) {
      this.logger.debug(`seed: params check skipped: ${errorMessage(error)}`)
      return { refresh: [], full: [] }
    }
  }

  private async homeManifest(state: SeedState): Promise<ResolvedManifest | null> {
    const key = `${state.seededAt}|${state.manifestSha256 ?? ''}|${state.files.manifest ?? ''}`
    if (this.manifestMemo?.key !== key) {
      // A broken manifest is memoized as null too, so polls don't re-parse it.
      const manifest = await this.home(state).then(home => home.manifest, (error: unknown) => {
        this.logger.debug(`seed: home manifest unreadable: ${errorMessage(error)}`)
        return null
      })
      this.manifestMemo = { key, manifest }
    }
    return this.manifestMemo.manifest
  }

  /** Known param keys with stored values; unset keys `null`. */
  private async knownParams(definition: SeedDefinition, state: SeedState | null): Promise<ParamValues> {
    if (state === null)
      return {}
    const manifest = await this.homeManifest(state)
    return displayParams(state.params, paramSource(definition, manifest).displayKeys)
  }

  /** The params a refresh without `--set` would apply: what the refresh form shows, so Enter keeps it. */
  async refreshPreview(): Promise<ParamValues> {
    const definition = this.configured()
    const state = await readSeedState(this.homeDir, this.logger)
    if (state === null)
      throw notSeeded()
    assertAttached(state)
    assertSameSource(definition, state)
    const source = paramSource(definition, await this.homeManifest(state))
    const { params } = await this.refreshParams(definition, source, state, undefined, true)
    return params
  }

  /**
   * Validates refresh values without running anything: the issues `refresh({ params })` would fail with
   * (unknown or non-refresh params, schema). `[]` when they are valid.
   */
  async checkRefreshParams(params: Record<string, unknown>): Promise<ParamIssue[]> {
    const definition = this.configured()
    const state = await readSeedState(this.homeDir, this.logger)
    if (state === null)
      throw notSeeded()
    assertAttached(state)
    assertSameSource(definition, state)
    const source = paramSource(definition, await this.homeManifest(state))
    try {
      await this.refreshParams(definition, source, state, params, true)
      return []
    }
    catch (error) {
      const issues = paramIssues.safeParse(error instanceof SidegresError && error.code === 'SEED_PARAM_INVALID'
        ? error.details
        : undefined)
      if (!issues.success)
        throw error
      return issues.data.issues
    }
  }

  /**
   * `StatusResult.seed`: files and memory only (no SQL, no network, no cache scan).
   * `recheckStale: false` never starts the background staleness check, which waits for the database lock.
   */
  async summary(options: { recheckStale?: boolean } = {}): Promise<SeedSummary> {
    const definition = this.configured()
    const state = await readSeedState(this.homeDir, this.logger)
    const manifest = state === null
      ? null
      : await this.homeManifest(state)
    const source = paramSource(definition, manifest)
    const snapshot = async (name: string) => !this.memory && await readSnapshot(this.homeDir, name).catch(() => null) !== null
    const running = this.current
    const detached = state !== null && isDetached(state)
    const sourceChanged = state !== null && state.sourceId !== definition.sourceId
    // Live hooks only run on data the seed state describes, from the configured source.
    const live = state !== null && !detached && !sourceChanged
      ? state
      : null
    if (live !== null && running === null && options.recheckStale !== false)
      this.recheckStale(definition, live)
    return {
      label: definition.label,
      version: state?.version ?? null,
      seededAt: state?.seededAt ?? null,
      refreshedAt: state?.refreshedAt ?? null,
      stale: live === null
        ? null
        : this.staleCache ?? null,
      newerVersion: await cachedNewerVersion(definition, state),
      running: running === null
        ? null
        : { operation: running.operation, phase: running.phase, startedAt: running.startedAt },
      startupError: this.startupError,
      canRefresh: live !== null && this.refreshAvailable(definition, live, manifest),
      canReset: state !== null && !sourceChanged && (this.memory || await snapshot(SEED_SNAPSHOT)),
      canUndo: await snapshot(PRE_SEED_SNAPSHOT),
      canVerify: live !== null && (manifest !== null
        ? live.files.verify !== null && definition.verify !== undefined
        : definition.verify !== undefined),
      refreshParams: [...source.refreshOn],
      refreshParamFields: source.refreshOn.map((key) => {
        const field = manifest?.paramFields?.find(entry => entry.key === key)
        return {
          key,
          type: field?.type ?? 'string',
          description: field?.description ?? null,
        }
      }),
      // The seed's capability, not this state's: menu reasons tell 'no refresh step' apart from 'reseed to refresh'.
      hasRefreshStep: definition.refresh !== undefined && (manifest === null || manifest.files.refresh !== null),
      memory: this.memory,
      // Manifest seeds always define `isStale`; it only checks when the manifest has a stale query.
      hasStaleCheck: definition.isStale !== undefined && (manifest === null || manifest.staleQuery !== null),
      hasAfter: definition.after !== undefined,
      detached,
      sourceChanged,
      params: state === null
        ? {}
        : displayParams(state.params, source.displayKeys),
    }
  }

  async status(options: OperationOptions = {}): Promise<SeedStatus> {
    const signal = options.signal ?? new AbortController().signal
    const definition = this.configured()
    const operation = this.current?.operation
    const state = await readSeedState(this.homeDir, this.logger)
    const snapshots: { name: string, bytes: number }[] = []
    if (!this.memory) {
      for (const name of [SEED_SNAPSHOT, PRE_SEED_SNAPSHOT]) {
        const snapshot = await readSnapshot(this.homeDir, name).catch(() => null)
        if (snapshot !== null)
          snapshots.push({ name, bytes: snapshot.sizeBytes })
      }
    }
    const live = state !== null && !isDetached(state) && state.sourceId === definition.sourceId
      ? state
      : null
    const status: SeedStatus = {
      configured: true,
      label: definition.label,
      sourceId: definition.sourceId,
      seeded: state,
      stale: live === null
        ? null
        : this.current !== null
          ? this.staleCache ?? null
          : await this.cachedStale(definition, live, signal),
      paramsChanged: live === null
        ? { refresh: [], full: [] }
        : await this.paramsChanged(definition, live, signal),
      newerVersion: await cachedNewerVersion(definition, state),
      configChangedSinceStart: await this.configChanged(),
      project: { snapshots, filesBytes: await directorySize(seedDir(this.homeDir)) },
      cache: await seedCacheUsage(definition.cacheDir),
      running: operation === undefined
        ? 'idle'
        : operation === 'seed.refresh' || operation === 'seed.verify'
          ? 'refreshing'
          : 'seeding',
      params: await this.knownParams(definition, state),
    }
    // The checks above fall back on errors, a cancellation too: report it instead of a partial status.
    if (signal.aborted)
      throw new SidegresError('ABORTED', 'seed status was cancelled')
    return status
  }

  /**
   * Background check after listening: the newest release (one request at most per day), one log line when it
   * differs from the seeded version. Never rejects; failures are debug-logged.
   */
  async checkForUpdate(options: { signal?: AbortSignal } = {}): Promise<string | null> {
    const definition = this.definition
    if (this.closed || definition?.checkLatest === undefined || !updateCheckEnabled(this.env))
      return null
    const checkLatest = definition.checkLatest.bind(definition)
    try {
      const latest = await checkLatest({
        cachedOnly: false,
        maxAgeMs: UPDATE_CHECK_INTERVAL_MS,
        now: () => this.clock().getTime(),
        signal: options.signal ?? new AbortController().signal,
        logger: this.logger,
      })
      const state = await readSeedState(this.homeDir, this.logger)
      // Another source's release says nothing about the data of the seeded one.
      if (latest === null || state === null || state.sourceId !== definition.sourceId || latest.tag === state.version)
        return null
      // A pinned version would reseed the same release.
      if (definition.pinnedVersion === undefined)
        this.logger.info(`seed: newer release ${escapeControl(latest.tag)} available (t then s)`)
      return latest.tag
    }
    catch (error) {
      this.logger.debug(`seed: update check failed: ${errorMessage(error)}`)
      return null
    }
  }

  /** Works without a configured seed. */
  prune(options: { all?: boolean } = {}): Promise<SeedCacheRemoved> {
    const root = this.definition?.cacheDir
    return pruneSeedCache({
      ...options,
      ...(root === undefined
        ? {}
        : { root }),
    })
  }
}
