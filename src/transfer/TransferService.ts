import type { Database } from '../database/index.ts'
import type { Logger } from '../logger.ts'
import type { BuiltDatabase } from './archive/index.ts'
import type { SwapOptions } from './swap.ts'
import type {
  CaptureStartOptions,
  CaptureState,
  CaptureStopOptions,
  ExportOptions,
  ImportOptions,
  OperationOptions,
  ResetOptions,
  Snapshot,
  SnapshotRestoreOptions,
  SnapshotSaveOptions,
  TransferOperations,
  TransferResult,
} from './types.ts'
import { isAbsolute, resolve } from 'pathe'
import { MEMORY_DATA_DIR } from '../defaults.ts'
import { EngineDisposalError, SidegresError } from '../errors.ts'
import { CAPTURE_BASELINE, checkSnapshotName, deleteCapture, deleteSnapshot, detachSeedState, inspectSnapshot, isStagedPreSeedName, latestSnapshotSelection, listSnapshots, listSnapshotSelections, readCaptureState } from '../home/index.ts'
import { buildFromArchive, exportArchive } from './archive/index.ts'
import { isDeltaFile } from './diff/apply.ts'
import { exportDelta, resolveBaseline } from './diff/exportDelta.ts'
import { importDelta } from './diff/importDelta.ts'
import { defaultDeltaFile, localClockTime } from './files.ts'
import { importArchive, resetEmpty, restoreSnapshot, saveSnapshot } from './snapshots.ts'
import { checkSettingNames, errorMessage } from './sql/apply.ts'
import { dumpSql } from './sql/dump.ts'
import { importSql } from './sql/importSql.ts'
import { assertReplacementAvailable, swapDataDir } from './swap.ts'
import { progressUpdate } from './types.ts'

export interface TransferHome {
  /** Absolute path. */
  homeDir: string
  /** Absolute path or `memory://`. */
  dataDir: string
}

/** The server's client connections; absent offline. */
export interface TransferConnections {
  /** FATAL `57P01` to every main-database connection, without waiting for their cleanup. Returns the count. */
  terminateForSwap: () => number
}

export interface TransferServiceOptions {
  extensions: readonly string[]
  synchronousCommit: boolean
  /** Live extension policy. Offline transfers preserve the archive's catalog. */
  autoCreateExtension?: boolean
  /** Left out of schema fingerprints and deltas, in addition to the defaults. */
  excludeTables?: readonly string[]
}

export interface TransferServiceDeps {
  database: Database
  home: TransferHome
  connections?: TransferConnections
  logger: Logger
  options: TransferServiceOptions
  /** Monotonic ms for `durationMs`. */
  now?: () => number
  /** Wall clock ms for timestamps (capture start, delta header). */
  clock?: () => number
}

export interface OperationContext {
  /** Aborted by the caller's signal or by `TransferService.close()`. */
  readonly signal: AbortSignal
  progress: (phase: string, done?: number, total?: number, detail?: string) => void
  /** Throws `ABORTED` once the signal fired. Call between steps. */
  checkAborted: () => void
  elapsedMs: () => number
}

export type WithLock = <T>(step: () => Promise<T>) => Promise<T>

function abortedError() {
  return new SidegresError('ABORTED', 'The transfer operation was aborted because the server is shutting down or the request was cancelled')
}

/** `--format`, else from the extension. */
export function exportFormat(file: string, format?: 'sql' | 'tgz') {
  if (format) {
    return format
  }
  const lower = file.toLowerCase()
  if (lower.endsWith('.tgz') || lower.endsWith('.tar.gz')) {
    return 'tgz'
  }
  if (lower.endsWith('.sql')) {
    return 'sql'
  }
  throw new SidegresError('USAGE', `Cannot tell the export format from ${file}; use a .sql, .tgz or .tar.gz name, or --format`)
}

/** The single entry point for data operations, online and offline. One operation at a time. */
export class TransferService implements TransferOperations {
  readonly database: Database
  readonly home: TransferHome
  readonly connections: TransferConnections | null
  readonly logger: Logger
  readonly options: TransferServiceOptions
  readonly clock: () => number
  private readonly now: () => number
  private readonly closing = new AbortController()
  private readonly warn = (message: string) => this.logger.warn(message)
  private running: { operation: string, done: Promise<unknown> } | null = null
  private background: { controller: AbortController, done: Promise<unknown> } | null = null

  constructor(deps: TransferServiceDeps) {
    const { homeDir, dataDir } = deps.home
    if (!isAbsolute(homeDir) || (dataDir !== MEMORY_DATA_DIR && !isAbsolute(dataDir))) {
      throw new SidegresError('INTERNAL_ERROR', `TransferService needs absolute paths (home ${homeDir}, data ${dataDir})`)
    }
    this.database = deps.database
    this.home = deps.home
    this.connections = deps.connections ?? null
    this.logger = deps.logger
    this.options = deps.options
    this.now = deps.now ?? (() => performance.now())
    this.clock = deps.clock ?? (() => Date.now())
  }

  get busy() {
    return this.running !== null
  }

  /**
   * Runs one operation: `BUSY` if another runs, otherwise holds the database lock as internal owner `transfer` for the
   * whole of `fn`.
   */
  run<T>(operation: string, options: OperationOptions, fn: (context: OperationContext) => Promise<T>): Promise<T> {
    return this.runScoped(operation, options, (context, withLock) => withLock(() => fn(context)))
  }

  /** Like `run`, but holds the database lock only inside `withLock`, so clients keep working between those steps. */
  runScoped<T>(operation: string, options: OperationOptions, fn: (context: OperationContext, withLock: WithLock) => Promise<T>): Promise<T> {
    if (this.running !== null) {
      return Promise.reject(new SidegresError('BUSY', `Another transfer operation is running (${this.running.operation})`, {
        details: { running: this.running.operation },
      }))
    }
    const { context, withLock } = this.operationContext(options, false)
    // Take the slot before the abort below: an abort listener that starts another operation must see it.
    const running: { operation: string, done: Promise<unknown> } = {
      operation,
      done: Promise.resolve(),
    }
    this.running = running
    const done = this.preemptBackground().then(async () => {
      context.checkAborted()
      return fn(context, withLock)
    })
    running.done = done
    const clear = () => {
      if (this.running === running) {
        this.running = null
      }
    }
    done.then(clear, clear)
    return done
  }

  /**
   * Runs `fn` under the lock only while no operation runs, without taking the operation slot: an operation that starts
   * meanwhile aborts it and waits for it to settle instead of failing with `BUSY`. `null` when it did not start.
   */
  runBackground<T>(fn: (context: OperationContext) => Promise<T>): Promise<T> | null {
    if (this.running !== null || this.background !== null || this.closing.signal.aborted) {
      return null
    }
    const controller = new AbortController()
    const { context, withLock } = this.operationContext({ signal: controller.signal }, true)
    const done = Promise.resolve().then(() => withLock(() => fn(context)))
    const background = { controller, done }
    this.background = background
    const clear = () => {
      if (this.background === background) {
        this.background = null
      }
    }
    done.then(clear, clear)
    return done
  }

  /** Aborts a background run and settles once it let go of the database. */
  private preemptBackground(): Promise<void> {
    const background = this.background
    if (background === null) {
      return Promise.resolve()
    }
    background.controller.abort()
    return background.done.then(() => {}, () => {})
  }

  private operationContext(options: OperationOptions, quiet: boolean): { context: OperationContext, withLock: WithLock } {
    const signal = options.signal
      ? AbortSignal.any([this.closing.signal, options.signal])
      : this.closing.signal
    const startedAt = this.now()
    const context: OperationContext = {
      signal,
      progress: (phase, done, total, detail) => {
        try {
          options.onProgress?.(progressUpdate(phase, done, total, detail))
        }
        catch (error) {
          this.logger.debug(`Progress callback failed: ${error instanceof Error
            ? error.message
            : String(error)}`)
        }
      },
      checkAborted: () => {
        if (signal.aborted) {
          throw abortedError()
        }
      },
      elapsedMs: () => Math.max(0, Math.round(this.now() - startedAt)),
    }
    const { lockWaitSignal } = options
    let locked = false
    const withLock: WithLock = async (step) => {
      context.checkAborted()
      // Only a connection holds the lock for long; a WAL flush is over in moments.
      if (this.database.lock.owner?.kind === 'connection') {
        context.progress('wait')
      }
      if (!quiet) {
        this.warnIfBlocked()
      }
      const waitSignal = lockWaitSignal === undefined || locked
        ? signal
        : AbortSignal.any([signal, lockWaitSignal])
      try {
        return await this.database.runInternal('transfer', async () => {
          locked = true
          context.checkAborted()
          try {
            return await step()
          }
          catch (error) {
            if (error instanceof EngineDisposalError) {
              this.database.retainStorageLease(error)
            }
            throw error
          }
        }, { signal: waitSignal })
      }
      catch (error) {
        if (!locked && lockWaitSignal?.aborted === true) {
          throw new SidegresError('ABORTED', 'The operation was cancelled while it waited for the database lock: its client went away', { cause: error })
        }
        throw error
      }
    }
    return { context, withLock }
  }

  /**
   * Builds a database from a `.tgz` and swaps it in (replace-import, restore, reset). Call inside `run`. Returns the counts
   * of the new data.
   */
  async replaceFromArchive(context: OperationContext, file: string, options: Pick<SwapOptions, 'failureCode' | 'onStep' | 'rename'>) {
    assertReplacementAvailable(this.database, options.failureCode)
    const built = await buildFromArchive({
      file,
      dataDir: this.home.dataDir,
      options: this.options,
      context,
    })
    await this.replaceDatabase(context, built, options)
    return { sizeBytes: built.sizeBytes, tableCount: built.tableCount, rowCount: built.rowCount }
  }

  /** Publishes a verified replacement inside `run`. The seed state no longer describes the data (the seed attaches it again). */
  async replaceDatabase(context: OperationContext, built: BuiltDatabase, options: Pick<SwapOptions, 'failureCode' | 'onStep' | 'rename'>) {
    context.progress('swap')
    const result = await swapDataDir({
      database: this.database,
      dataDir: this.home.dataDir,
      connections: this.connections,
      built,
      options: this.options,
      context,
      logger: this.logger,
      failureCode: options.failureCode,
      onStep: options.onStep,
      rename: options.rename,
    })
    await detachSeedState(this.home.homeDir).catch((error: unknown) => {
      this.logger.warn(`The data was replaced, but the seed state could not be marked as detached: ${errorMessage(error)}`)
    })
    return result
  }

  /**
   * For steps after a committed change (the swap): ignores the caller's abort and `close()`, which waits for them. Only
   * for work already inside the lock; steps before the commit keep the operation's context.
   */
  uncancellable(context: OperationContext): OperationContext {
    return {
      ...context,
      signal: new AbortController().signal,
      checkAborted: () => {},
    }
  }

  /** For user hooks after a committed change: ignores the caller's abort but stops on `close()`, so a hung hook cannot block shutdown. */
  closeOnly(context: OperationContext): OperationContext {
    const signal = this.closing.signal
    return {
      ...context,
      signal,
      checkAborted: () => {
        if (signal.aborted)
          throw abortedError()
      },
    }
  }

  /** One warning naming the connection the transfer has to wait for (forgotten `BEGIN` in psql blocks exports). */
  private warnIfBlocked() {
    const owner = this.database.lock.owner
    if (owner?.kind === 'connection') {
      this.logger.warn(`[transfer] waiting for #${owner.id} to finish its transaction or query (last statement: ${owner.loggedSql ?? owner.lastSql.slice(0, 80)})`)
    }
  }

  /**
   * Aborts a running operation (and a background one) and waits until they let go of the database; committed post-swap
   * steps (`uncancellable`) finish first. Later operations fail with `ABORTED`.
   */
  async close() {
    this.closing.abort()
    await Promise.all([
      this.running?.done.catch(() => {}),
      this.background?.done.catch(() => {}),
    ])
  }

  async export(options: ExportOptions): Promise<TransferResult> {
    const file = resolve(options.file)
    const format = exportFormat(file, options.format)
    if (options.onlyStructure && options.onlyData) {
      throw new SidegresError('USAGE', '--only-structure and --only-data exclude each other')
    }
    if (options.since !== undefined) {
      if (options.onlyStructure) {
        throw new SidegresError('USAGE', '--since writes rows; it cannot be combined with --only-structure')
      }
      if (format !== 'sql') {
        throw new SidegresError('USAGE', '--since writes a delta .sql file, not a .tgz archive')
      }
      const since = options.since
      return this.run('export', options, async context => exportDelta(this, context, {
        baseline: await resolveBaseline(this, since),
        file,
        force: options.force ?? false,
        operation: 'export',
      }))
    }
    if (format === 'sql') {
      return this.runScoped('export', options, (context, withLock) => dumpSql(this.database, {
        file,
        withLock,
        force: options.force ?? false,
        logger: this.logger,
        extensions: this.options.extensions,
        onlyStructure: options.onlyStructure,
        onlyData: options.onlyData,
        context,
      }))
    }
    if (options.onlyStructure || options.onlyData) {
      throw new SidegresError('USAGE', '--only-structure and --only-data apply to SQL exports only, not to .tgz archives')
    }
    return this.run('export', options, context => exportArchive({
      database: this.database,
      file,
      force: options.force ?? false,
      context,
    }))
  }

  async import(options: ImportOptions): Promise<TransferResult> {
    const lower = options.file.toLowerCase()
    if (lower.endsWith('.sql') || lower.endsWith('.dump')) {
      return this.importSql(options)
    }
    const file = resolve(options.file)
    if (!lower.endsWith('.tgz') && !lower.endsWith('.tar.gz')) {
      throw new SidegresError('USAGE', `Cannot import ${file}: supported files are .sql, .dump, .tgz and .tar.gz`)
    }
    if (options.mode !== 'replace') {
      throw new SidegresError('USAGE', '--merge is unavailable for .tgz archives; use --replace')
    }
    if (options.onConflict !== undefined || options.strict !== undefined) {
      throw new SidegresError('USAGE', '--on-conflict and --strict apply to delta files only')
    }
    if (options.settings !== undefined) {
      throw new SidegresError('USAGE', 'Settings apply to SQL files and dumps only, not to .tgz archives')
    }
    return this.run('import', options, context => importArchive(this, context, file, options.noBaseline ?? false))
  }

  /** SQL files and PostgreSQL dumps can replace or merge. Delta files can only merge. */
  async importSql(options: ImportOptions): Promise<TransferResult> {
    const file = resolve(options.file)
    if (!file.toLowerCase().endsWith('.dump') && await isDeltaFile(file).catch(() => false)) {
      if (options.mode !== 'merge') {
        throw new SidegresError('USAGE', `${file} is a delta file; deltas apply with --merge only`)
      }
      if (options.settings !== undefined) {
        throw new SidegresError('USAGE', `${file} is a delta file; settings apply to SQL files and dumps only`)
      }
      return this.run('import', options, context => importDelta(this, context, { file, onConflict: options.onConflict, strict: options.strict }))
    }
    if (options.onConflict !== undefined || options.strict !== undefined) {
      throw new SidegresError('USAGE', '--on-conflict and --strict apply to delta files only')
    }
    if (options.settings !== undefined) {
      checkSettingNames(options.settings)
    }
    return this.run('import', options, context => importSql(this, context, {
      file,
      mode: options.mode,
      noBaseline: options.noBaseline,
      settings: options.settings,
    }))
  }

  async snapshotSave(name: string, options: SnapshotSaveOptions = {}): Promise<TransferResult> {
    checkSnapshotName(name)
    return this.run('snapshot.save', options, context => saveSnapshot(this, context, name, {
      origin: 'manual',
      force: options.force ?? false,
      ...(options.expectedGeneration === undefined
        ? {}
        : { expectedGeneration: options.expectedGeneration }),
    }))
  }

  snapshotList(): Promise<Snapshot[]> {
    return listSnapshots(this.home.homeDir)
  }

  /** Snapshots with the generation that guards a restore, oldest first. */
  snapshotSelections() {
    return listSnapshotSelections(this.home.homeDir)
  }

  latestSnapshotForRestore() {
    return latestSnapshotSelection(this.home.homeDir)
  }

  snapshotInspect(name: string) {
    return inspectSnapshot(this.home.homeDir, name)
  }

  async snapshotRestore(name: string, options: SnapshotRestoreOptions = {}): Promise<TransferResult> {
    checkSnapshotName(name, { allowReserved: true })
    return this.run('snapshot.restore', options, context => restoreSnapshot(this, context, name, 'snapshot.restore', options.expectedGeneration))
  }

  async snapshotDelete(name: string, options: OperationOptions = {}): Promise<void> {
    checkSnapshotName(name, {
      allowReserved: isStagedPreSeedName(name),
    })
    await this.run('snapshot.delete', options, async (context) => {
      context.progress('delete')
      if (!await deleteSnapshot(this.home.homeDir, name)) {
        throw new SidegresError('SNAPSHOT_NOT_FOUND', `No snapshot named ${name}`, {
          details: { name },
        })
      }
    })
  }

  captureStatus(): Promise<CaptureState | null> {
    return readCaptureState(this.home.homeDir, this.warn)
  }

  /** Publishes the capture timestamp with the `@capture` snapshot. */
  captureStart(options: CaptureStartOptions = {}): Promise<CaptureState> {
    return this.run('capture.start', options, async (context) => {
      const { homeDir } = this.home
      const active = await readCaptureState(homeDir, this.warn)
      if (active !== null && !options.restart) {
        throw new SidegresError('CAPTURE_ACTIVE', `A capture is active since ${active.startedAt}; stop it first or pass --restart`, {
          details: active,
        })
      }
      const startedAt = this.clock()
      const state: CaptureState = {
        baseline: CAPTURE_BASELINE,
        startedAt: new Date(startedAt).toISOString(),
      }
      await saveSnapshot(this, context, CAPTURE_BASELINE, {
        origin: 'capture',
        force: true,
        captureStartedAt: state.startedAt,
      })
      this.logger.info(`capturing since ${localClockTime(startedAt)}`)
      return state
    })
  }

  /**
   * Writes the delta since `@capture` (default `./delta-<timestamp>.sql`), then removes the capture.
   * `discard` drops them without writing. On failure (e.g. `SCHEMA_MISMATCH`) the baseline is kept.
   */
  captureStop(options: CaptureStopOptions = {}): Promise<TransferResult> {
    return this.run('capture.stop', options, async (context) => {
      const { homeDir } = this.home
      const active = await readCaptureState(homeDir, this.warn)
      if (active === null) {
        throw new SidegresError('CAPTURE_NOT_ACTIVE', 'No capture is active; start one with capture start')
      }
      if (options.expectedStartedAt !== undefined && active.startedAt !== options.expectedStartedAt) {
        throw new SidegresError('CAPTURE_NOT_ACTIVE', `The capture started at ${options.expectedStartedAt} ended; another capture runs since ${active.startedAt}`, {
          details: { expected: options.expectedStartedAt, active: active.startedAt },
        })
      }
      if (options.discard) {
        await deleteCapture(homeDir)
        return {
          operation: 'capture.stop',
          file: null,
          sizeBytes: null,
          format: null,
          tableCount: 0,
          rowCount: 0,
          durationMs: context.elapsedMs(),
        }
      }
      const file = resolve(options.file ?? defaultDeltaFile(this.clock()))
      const baseline = await resolveBaseline(this, CAPTURE_BASELINE)
      const result = await exportDelta(this, context, {
        baseline: { ...baseline, label: `${CAPTURE_BASELINE} ${active.startedAt}` },
        file,
        force: options.force ?? false,
        operation: 'capture.stop',
      })
      await this.cleanUpCapture()
      return result
    })
  }

  /** The delta is written. Report any capture cleanup failure as a warning. */
  private async cleanUpCapture() {
    try {
      await deleteCapture(this.home.homeDir)
    }
    catch (error) {
      this.logger.warn(`The delta is written, but the capture could not be cleaned up: ${error instanceof Error
        ? error.message
        : String(error)}`)
    }
  }

  async reset(options: ResetOptions & SnapshotRestoreOptions = {}): Promise<TransferResult> {
    const to = options.to
    if (to === undefined) {
      if (options.expectedGeneration !== undefined) {
        throw new SidegresError('USAGE', 'A snapshot generation requires a snapshot name')
      }
      return this.run('reset', options, context => resetEmpty(this, context))
    }
    checkSnapshotName(to, { allowReserved: true })
    return this.run('reset', options, context => restoreSnapshot(this, context, to, 'reset', options.expectedGeneration))
  }
}
