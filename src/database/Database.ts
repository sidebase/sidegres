import type { PGlite } from '@electric-sql/pglite'
import type { Logger } from '../logger.ts'
import type { TransactionStatusCode } from '../protocol/index.ts'
import type { Clock, TimerHandle } from './clock.ts'
import type { InjectedInstance, PGliteInstance } from './createPGlite.ts'
import type { DatabaseLockOptions, InternalOwnerKind, LockOwner } from './DatabaseLock.ts'
import type { ErrorHandlers } from './errorHandlers.ts'
import type { ObjectEffects } from './sessionObjects.ts'
import type { SessionSettings } from './sessionSettings.ts'
import type { WaitTimeout } from './waitTimeout.ts'
import { Buffer } from 'node:buffer'
import { z } from 'zod'
import { EngineDisposalError, SidegresError } from '../errors.ts'
import { escapeControl } from '../logger.ts'
import { BackendMessageType, cstr, dataRows, errorResponse, FrontendMessageType, hasBackendMessage, hasErrorResponse, lastBackendMessageType, message, MESSAGE_HEADER_LENGTH, readCstr, readErrorFields, readFinalStatus, readyForQuery, simpleQuery, sync, TransactionStatus } from '../protocol/index.ts'
import { resolveClock } from './clock.ts'
import { DatabaseLock, LOCK_WARN_MS } from './DatabaseLock.ts'
import { readErrorHandlers, restoreAfterStackOverflow } from './errorHandlers.ts'
import { cleanupSql, existingSql, objectEffects, TEMP_RELATIONS_SQL } from './sessionObjects.ts'
import { afterFreshReset, changedSettings, closedStatement, defaultsReset, freshSetStatements, freshStatements, isCustomSetting, mergeSettings, messageStatement, readSnapshot, restoreStatements, sameSetting, sessionEffects, snapshotSql, switchStatements, UNREAD } from './sessionSettings.ts'
import { waitTimeout } from './waitTimeout.ts'

/** Writes a tiny WAL record and flushes the WAL up to it, including all earlier commits (4th argument, Postgres 17+). */
const FLUSH_WAL_SQL = `SELECT pg_logical_emit_message(false, 'pglite', 'flush', true)`
export const WAL_FLUSH_INTERVAL_MS = 1000
/** NodeFS writes directly. PostgreSQL chooses when to flush its WAL. */
const EXEC_OPTIONS = { syncToFs: false }
/**
 * Larger answers to one message are dropped and fail with `RESULT_TOO_LARGE`: a single socket write of more than
 * 2^31 - 1 bytes fails (EINVAL), which closed the connection without a word.
 */
export const DEFAULT_MAX_RESULT_BYTES = 2 ** 31 - 1
export const RESULT_TOO_LARGE_ERROR_CODE = 'RESULT_TOO_LARGE'
/** A trailing ReadyForQuery: type, length, status. */
const READY_FOR_QUERY_BYTES = 6
/** Bounds the snapshot query and the remembered statement names. */
const MAX_CUSTOM_SETTINGS = 256
const MAX_CHANGING_STATEMENTS = 4096
/** Names of setting-changing statements past the registry; beyond that their names are lost too (fail closed for good). */
const MAX_UNTRACKED_STATEMENTS = 65_536
/** Taken around the values a RESET in a transaction returns to. */
const RESET_SAVEPOINT = 'sidegres_reset'
/** Statements that may create or remove SQL-level session objects: only these are inspected further. */
const OBJECT_WORDS = /\b(?:prepare|deallocate|declare|close|temp|temporary|pg_temp)\b/i

/** The session settings a connection set, kept while another connection uses the database. */
interface OwnerSession {
  /** Settings it may have changed since they were last read; `null`: unknown which. */
  touched: Set<string> | null
  /** Settings that differ from a fresh session; `null`: none. */
  settings: SessionSettings | null
  /** SQL-level objects it created in the shared session, removed when it closes. */
  prepared: Set<string>
  cursors: Set<string>
  tempOids: Set<string>
  /** It ran SQL too long to scan: a full reset before the next owner, as it may have set any custom setting. */
  unscanned: boolean
  /** Settings from the startup packet: what RESET goes back to. */
  startup: SessionSettings | null
  /** The startup settings were never applied yet: one PGlite refuses ends the connection, as in Postgres. */
  startupUnchecked: boolean
}

function withoutSetting(settings: SessionSettings | null, name: string): SessionSettings | null {
  const kept = new Map([
    ...settings ?? [],
  ].filter(([key]) => key !== name))
  return kept.size === 0
    ? null
    : kept
}

/** A prepared statement whose SQL was too long to scan (`SessionEffects.known` null). */
const UNSCANNED = 'unscanned'

type StatementEffects = string[] | null | typeof UNSCANNED

/** Both statements' effects, for a name that may still hold either: the wider marker wins. */
function mergeEffects(a: StatementEffects, b: StatementEffects): StatementEffects {
  if (a === UNSCANNED || b === UNSCANNED)
    return UNSCANNED
  if (a === null || b === null)
    return null
  return [
    ...new Set([
      ...a,
      ...b,
    ]),
  ]
}

export interface DatabaseOptions extends DatabaseLockOptions {
  /** Periodic WAL flush (only with synchronous commit off) and the long-hold warning. Off for shadow databases. */
  backgroundTasks: boolean
  /** Limit for the answer to one message (default `DEFAULT_MAX_RESULT_BYTES`). */
  maxResultBytes?: number
  /** Call `onStackOverflows` once an engine has recovered from this many stack overflows. Unset = never. */
  stackOverflowLimit?: number
}

function size(bytes: number) {
  return bytes < 1024 ** 2
    ? `${Math.ceil(bytes / 1024)} KB`
    : `${Math.ceil(bytes / 1024 ** 2)} MB`
}

/** The answer to one message was larger than `maxResultBytes` and was dropped; the statement itself ran. */
export class ResultTooLargeError extends SidegresError {
  readonly bytes: number
  readonly limitBytes: number
  /** Status of the ReadyForQuery the dropped answer ended with; `null` if it had none (e.g. `Execute`). */
  readonly status: TransactionStatusCode | null

  constructor(bytes: number, limitBytes: number, status: TransactionStatusCode | null) {
    super(RESULT_TOO_LARGE_ERROR_CODE, `result too large: ${size(bytes)} exceeds the ${size(limitBytes)} limit for one answer; select fewer rows or columns`, {
      details: { bytes, limitBytes },
    })
    this.name = 'ResultTooLargeError'
    this.bytes = bytes
    this.limitBytes = limitBytes
    this.status = status
  }
}

export interface DatabaseDeps extends Partial<Clock> {
  options: DatabaseOptions
  logger: Logger
  /** Called once when the engine exits (Emscripten `ExitStatus`); every later call fails with that error. */
  onEngineExit?: (error: SidegresError, kind: EngineExitKind) => void
  /** A likely cause of an engine exit, such as a full disk: the text for its message, and the SQLSTATE clients get. */
  explainExit?: () => { text: string, sqlState: string } | null
  /**
   * The engine recovered from `stackOverflowLimit` stack overflows: each may leave state of its cut-off statement
   * behind (memory, a raised pg_stat_statements nesting counter), so the caller may reopen it when convenient.
   */
  onStackOverflows?: () => void
}

/**
 * `exit`: PGlite threw its `ExitStatus`, or a query of our own got no answer. `lostAnswer`: a client message got no
 * (full) answer and the error query after it got none either; PGlite swallowed the exit of one bad statement.
 */
export type EngineExitKind = 'exit' | 'lostAnswer'

const engineExitSchema = z.object({
  name: z.literal('ExitStatus'),
  status: z.number().optional(),
})
const byte = (type: string) => type.charCodeAt(0)
const BATCH_END_TYPES = new Set([FrontendMessageType.Query, FrontendMessageType.Sync, FrontendMessageType.FunctionCall].map(byte))
/** Extended messages Postgres always answers, unless it skips to the next Sync after an error. */
const EXTENDED_ANSWERED_TYPES = new Set([
  FrontendMessageType.Parse,
  FrontendMessageType.Bind,
  FrontendMessageType.Describe,
  FrontendMessageType.Execute,
  FrontendMessageType.Close,
].map(byte))
const EXECUTE_ENDS = new Set([
  BackendMessageType.CommandComplete,
  BackendMessageType.EmptyQueryResponse,
  BackendMessageType.PortalSuspended,
  BackendMessageType.ErrorResponse,
].map(byte))
/**
 * PGlite swallows a JS exception inside the engine (a V8 stack overflow on a deeply nested statement) and answers
 * nothing, with the statement half run. An error raised on purpose makes Postgres abort it like any failed statement.
 */
/**
 * Fails in the raw parser, before any catalog, buffer or lock access: after a lost answer the engine may still hold
 * state of the cut-off statement, and its error recovery (abort, release) must run before anything else does.
 */
const LOST_PROBE_SQL = 'sidegres lost answer'
const SYNTAX_ERROR = '42601'
const TARGET_PORTAL = 'P'
/**
 * Closes the portal the lost message ran. An overflow while a portal ran skips the `PG_CATCH` that marks it failed: it
 * stays active, and Postgres refuses to drop it (24000) from then on. Close has no aborted-transaction check, closing a
 * missing portal is no error, and nothing touches the catalog.
 */
function portalProbe(portal: string) {
  return Buffer.concat([
    message(FrontendMessageType.Close, Buffer.from(TARGET_PORTAL), cstr(portal)),
    sync(),
  ])
}
const ACTIVE_PORTAL_ERROR = '24000'

/** The portal a message runs: the unnamed one for a Query, the named one for an Execute; `null` for none. */
function portalRun(sent: Uint8Array) {
  const type = String.fromCharCode(sent[0] ?? 0)
  if (type === FrontendMessageType.Query)
    return ''
  return type === FrontendMessageType.Execute
    ? readCstr(Buffer.from(sent.buffer, sent.byteOffset, sent.byteLength), MESSAGE_HEADER_LENGTH).value
    : null
}
const LOST_ERROR = errorResponse('PGlite failed the statement without an error, most likely it ran out of stack', {
  code: '54001',
  hint: 'Simplify the statement, for example nest fewer expressions.',
})

function ownerLabel(owner: LockOwner) {
  return owner.kind === 'connection'
    ? `#${owner.id}`
    : owner.kind
}

/** Settings that decide what a statement's names, literals and casts mean, or what it may see. Always read live: a `SET LOCAL` is only seen for these. */
const PARSE_SETTINGS = [
  'search_path',
  'role',
  'session_authorization',
  'timezone',
  'datestyle',
  'intervalstyle',
  'standard_conforming_strings',
  'backslash_quote',
  'default_text_search_config',
  'transform_null_equals',
  'array_nulls',
  'lc_monetary',
  'lc_numeric',
  'lc_time',
  'extra_float_digits',
  'timezone_abbreviations',
  'xmloption',
  'session_replication_role',
]
const PLAIN_NAME = /^[a-z_][\w.]*$/
/** Settings Parse never reads: timeouts, logging, memory, and planner settings (the plan is made at Bind, in the borrower's own session). */
const NOT_PARSE_SETTINGS = new Set([
  'application_name',
  'statement_timeout',
  'lock_timeout',
  'idle_in_transaction_session_timeout',
  'idle_session_timeout',
  'transaction_timeout',
  'client_min_messages',
  'work_mem',
  'maintenance_work_mem',
  'temp_buffers',
  'random_page_cost',
  'seq_page_cost',
  'effective_cache_size',
  'effective_io_concurrency',
  'from_collapse_limit',
  'join_collapse_limit',
  'geqo',
  'plan_cache_mode',
])
const NOT_PARSE_PREFIX = /^(?:log_|jit|enable_|cpu_|parallel_|min_parallel_|geqo_)/

function ignoredByParse(name: string) {
  return NOT_PARSE_SETTINGS.has(name) || NOT_PARSE_PREFIX.test(name)
}
/**
 * The session holds a relation lock stronger than DML takes, or an object lock stronger than a lookup (`ALTER TYPE`,
 * `ALTER DOMAIN`): uncommitted DDL another session would wait for.
 */
const STRONG_RELATION_LOCK_SQL = `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_locks WHERE pid = pg_catalog.pg_backend_pid() AND ((locktype = 'relation' AND mode NOT IN ('AccessShareLock', 'RowShareLock', 'RowExclusiveLock')) OR (locktype = 'object' AND mode <> 'AccessShareLock')))`

/** One PGlite instance and the lock that serializes the connections using it. */
export class Database {
  readonly lock: DatabaseLock
  private instance: PGliteInstance | InjectedInstance | null
  private readonly logger: Logger
  private readonly clock: Clock
  private readonly timers = new Set<TimerHandle>()
  private closed = false
  private disposalFailure: EngineDisposalError | null = null
  /** The engine `recover` is opening: `close` waits for it, so the storage lease is not released while it opens the directory. */
  private reopening: Promise<unknown> | null = null
  /** Something ran since the last WAL flush. */
  private dirty = false
  private flushing = false
  private engineExit: SidegresError | null = null
  /** PGlite skips extended messages after an error until the next Sync. */
  private skippingToSync = false
  private readonly onEngineExit: ((error: SidegresError, kind: EngineExitKind) => void) | undefined
  private readonly onStackOverflows: (() => void) | undefined
  private readonly stackOverflowLimit: number | undefined
  /** Stack overflows the current engine recovered from. */
  private stackOverflows = 0
  private readonly maxResultBytes: number
  private readonly explainExit: (() => { text: string, sqlState: string } | null) | undefined
  /** Whose settings the PGlite session holds: `null` a fresh session's; an internal owner's are unknown. */
  private loaded: LockOwner | null = null
  /** A switch failed half-way: whatever the session holds, the next switch resets it first. */
  private unknownSession = false
  private readonly sessions = new WeakMap<LockOwner, OwnerSession>()
  /** Who created each prepared statement and `WITH HOLD` cursor: names are shared by all connections (one session). */
  private readonly objectOwners = {
    prepared: new Map<string, OwnerSession>(),
    cursors: new Map<string, OwnerSession>(),
  }

  /** Settings of a fresh session (after `sessionResetSql`). */
  private baseline: Map<string, string> | null = null
  /** Custom setting names seen in statements: Postgres does not list them. */
  private readonly customSettings = new Set<string>()
  /** Prepared statements (names are unique per connection) whose execution may change settings, with the settings (`null`: unknown). */
  private readonly changingStatements = new Map<string, StatementEffects>()
  /** Statements that change settings but did not fit the registry: a Bind of one gets a full reset. */
  private readonly untrackedStatements = new Set<string>()
  /** More of those than `untrackedStatements` holds: any statement not in the registry may change settings. */
  private untrackedLost = false

  constructor(instance: PGliteInstance | InjectedInstance, deps: DatabaseDeps) {
    this.instance = instance
    this.logger = deps.logger
    this.onEngineExit = deps.onEngineExit
    this.onStackOverflows = deps.onStackOverflows
    this.stackOverflowLimit = deps.options.stackOverflowLimit
    this.explainExit = deps.explainExit
    this.clock = resolveClock(deps)
    this.maxResultBytes = deps.options.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES
    this.lock = new DatabaseLock({
      ...deps,
      options: { borrowAfterMs: deps.options.borrowAfterMs, lockTimeoutMs: deps.options.lockTimeoutMs },
    })
    if (deps.options.backgroundTasks) {
      this.every(LOCK_WARN_MS, () => this.lock.warnIfBlocked())
      if (!instance.synchronousCommit && !('injected' in instance)) {
        this.every(WAL_FLUSH_INTERVAL_MS, () => void this.flushWal())
      }
    }
  }

  /** Whether an instance is still attached, including one that failed to close. */
  get hasInstance() {
    return this.instance !== null
  }

  get sessionResetSql() {
    return this.current().sessionResetSql
  }

  retainStorageLease(error: EngineDisposalError) {
    this.disposalFailure ??= error
  }

  /**
   * Sends one wire-protocol message to PGlite. Caller must hold the lock. A new owner first gets its own session settings
   * back; a borrower runs with the owner's.
   */
  async exec(message: Uint8Array): Promise<Buffer> {
    this.dirty = true
    await this.switchSession()
    this.noteSessionEffects(message)
    const response = await this.execTracked(message)
    this.noteClosedStatement(message, response)
    await this.restoreFreshValues(message, response)
    return response
  }

  /** A closed statement (Close, DEALLOCATE ALL and the disconnect cleanup send one each) leaves the registries. */
  private noteClosedStatement(message: Uint8Array, response: Buffer) {
    const name = closedStatement(message)
    if (name === null || !hasBackendMessage(response, BackendMessageType.CloseComplete))
      return
    this.changingStatements.delete(name)
    this.untrackedStatements.delete(name)
  }

  /**
   * What a statement under `name` may change, for Bind and for a re-Parse that may fail and leave it: the registry entry,
   * else UNSCANNED for effects past the registry (fail closed, as for unscanned SQL), else `undefined` (changes nothing).
   */
  private statementEffects(name: string): StatementEffects | undefined {
    return this.changingStatements.get(name) ?? (this.untrackedLost || this.untrackedStatements.has(name)
      ? UNSCANNED
      : undefined)
  }

  private forgetStatements() {
    this.changingStatements.clear()
    this.untrackedStatements.clear()
    this.untrackedLost = false
  }

  /**
   * After a lone `DISCARD ALL`, `RESET ALL`, `RESET SESSION AUTHORIZATION` or `RESET name`: the fresh session's values instead of
   * Postgres's defaults (in real Postgres, the server configuration), and the owner's saved settings with them.
   */
  private async restoreFreshValues(message: Uint8Array, response: Buffer) {
    const owner = this.lock.owner
    const baseline = this.baseline
    if (owner?.kind !== 'connection' || baseline === null || this.loaded !== owner || message[0] !== byte(FrontendMessageType.Query))
      return
    const statement = messageStatement(message)
    const reset = statement !== null && 'sql' in statement
      ? defaultsReset(statement.sql)
      : null
    const status = readFinalStatus(response, { rejectErrors: true })
    if (reset === null || (status !== TransactionStatus.Idle && status !== TransactionStatus.InTransaction))
      return
    const session = this.ownerSession(owner)
    const fresh = session.startup === null
      ? baseline
      : new Map([
          ...baseline,
          ...session.startup,
        ])
    if (status === TransactionStatus.InTransaction) {
      await this.restoreInTransaction(freshSetStatements(reset, fresh))
      // A rollback undoes it with the RESET: the settings are read at the next switch.
      if (typeof reset === 'object' && session.touched !== null)
        session.touched.add(reset.setting)
      else
        session.touched = null
      return
    }
    const statements = freshStatements(reset, fresh)
    if (statements.length > 0) {
      const restored = await this.execInternal(simpleQuery(statements.map(item => item.sql).join('; ')))
      if (readFinalStatus(restored, { rejectErrors: true }) !== TransactionStatus.Idle)
        return
    }
    const after = afterFreshReset(reset, session.settings, session.touched, session.startup)
    session.settings = after.settings
    session.touched = after.touched
  }

  /** Inside the client's transaction, so a rollback undoes them; a savepoint keeps a failure from aborting it. */
  private async restoreInTransaction(statements: Array<{ sql: string }>) {
    if (statements.length === 0)
      return
    const restored = await this.execInternal(simpleQuery([
      `SAVEPOINT ${RESET_SAVEPOINT}`,
      ...statements.map(item => item.sql),
      `RELEASE SAVEPOINT ${RESET_SAVEPOINT}`,
    ].join('; ')))
    if (readFinalStatus(restored, { rejectErrors: true }) === TransactionStatus.InTransaction)
      return
    await this.execInternal(simpleQuery(`ROLLBACK TO SAVEPOINT ${RESET_SAVEPOINT}; RELEASE SAVEPOINT ${RESET_SAVEPOINT}`))
    this.logger.warn(`could not restore the startup values after a RESET in a transaction; they have the defaults now`)
  }

  /** `execRaw`, tracking the SQL prepared statements, cursors and temporary tables a connection creates. */
  private async execTracked(message: Uint8Array): Promise<Buffer> {
    const owner = this.lock.owner
    // Simple queries only: a catalog read between extended messages would end their implicit transaction.
    const statement = owner?.kind === 'connection' && message[0] === byte(FrontendMessageType.Query) && !this.skippingToSync
      ? messageStatement(message)
      : null
    if (owner === null || statement === null || !('sql' in statement) || statement.statement !== undefined || !OBJECT_WORDS.test(statement.sql))
      return this.execRaw(message)
    const objects = objectEffects(statement.sql)
    if (objects === null)
      return this.execRaw(message)
    const before = await this.readObjects(objects)
    const response = await this.execRaw(message)
    const after = await this.readObjects(objects)
    const session = this.ownerSession(owner)
    // A failed DEALLOCATE or CLOSE (aborted transaction) leaves the object: still removed at disconnect.
    if (!hasErrorResponse(response)) {
      objects.deallocate.forEach(name => this.disown('prepared', name))
      objects.close.forEach(name => this.disown('cursors', name))
    }
    // New ones, and those this batch dropped and created again (`DEALLOCATE p; PREPARE p …`): the final state wins.
    const recreated: Record<'prepared' | 'cursors' | 'temp', readonly string[]> = {
      prepared: objects.deallocate,
      cursors: objects.close,
      temp: [],
    }
    for (const [set, kind] of [
      [session.prepared, 'prepared'],
      [session.cursors, 'cursors'],
      [session.tempOids, 'temp'],
    ] as const) {
      for (const name of after[kind]) {
        if (!before[kind].has(name) || recreated[kind].includes(name)) {
          if (kind !== 'temp')
            this.own(kind, name, session)
          set.add(name)
        }
      }
    }
    return response
  }

  /** `session` created `name`: one another connection made before is gone, no longer that one's to remove. */
  private own(kind: 'prepared' | 'cursors', name: string, session: OwnerSession) {
    const previous = this.objectOwners[kind].get(name)
    if (previous !== undefined && previous !== session)
      previous[kind].delete(name)
    this.objectOwners[kind].set(name, session)
  }

  private disown(kind: 'prepared' | 'cursors', name: string) {
    this.objectOwners[kind].get(name)?.[kind].delete(name)
    this.objectOwners[kind].delete(name)
  }

  /** Which of the objects `objects` names exist now (all temporary relations when it may create some). */
  private async readObjects(objects: ObjectEffects) {
    const read = async (sql: string | null) => sql === null
      ? new Set<string>()
      : new Set((await this.readRows(sql)).keys())
    return {
      prepared: await read(objects.prepare.length === 0
        ? null
        : existingSql('prepared', objects.prepare)),
      cursors: await read(objects.holdCursors.length === 0
        ? null
        : existingSql('cursor', objects.holdCursors)),
      temp: await read(objects.temp ? TEMP_RELATIONS_SQL : null),
    }
  }

  private async readRows(sql: string) {
    return readSnapshot(await this.execInternal(simpleQuery(sql)))
  }

  /** Removes the SQL-level objects `session` created that still exist. Caller holds the lock with the owner's settings loaded. */
  private async dropObjects(session: OwnerSession, kinds: { prepared: boolean, cursors: boolean, temp: boolean }) {
    const prepared = kinds.prepared && session.prepared.size > 0
      ? (await this.readRows(existingSql('prepared', session.prepared))).keys()
      : []
    const cursors = kinds.cursors && session.cursors.size > 0
      ? (await this.readRows(existingSql('cursor', session.cursors))).keys()
      : []
    const tempOids = kinds.temp
      ? [...session.tempOids]
      : []
    const statements = cleanupSql({ prepared, cursors, tempOids: [] })
    // All temporary relations at once; one at a time when that fails, so one that cannot be dropped keeps no others.
    const temp = cleanupSql({ prepared: [], cursors: [], tempOids })
    if (temp.length > 0 && !await this.cleanup(temp[0] ?? '')) {
      for (const oid of tempOids) {
        statements.push(...cleanupSql({
          prepared: [],
          cursors: [],
          tempOids: [oid],
        }))
      }
    }
    for (const sql of statements) {
      if (!await this.cleanup(sql))
        this.logger.warn(`could not remove a session object of a closed connection; it stays in the shared session: ${sql.slice(0, 80)}`)
    }
    for (const kind of ['prepared', 'cursors'] as const) {
      if (!kinds[kind])
        continue
      for (const name of session[kind]) {
        if (this.objectOwners[kind].get(name) === session)
          this.objectOwners[kind].delete(name)
      }
      session[kind].clear()
    }
    if (kinds.temp)
      session.tempOids.clear()
  }

  private async cleanup(sql: string) {
    return !hasErrorResponse(await this.execInternal(simpleQuery(sql)))
  }

  /**
   * `DEALLOCATE ALL` of the client `owner`: its own SQL-level prepared statements, not the other connections' (nor a
   * lender's, when it borrows the lock).
   */
  async deallocatePrepared(owner: LockOwner) {
    const session = this.sessions.get(owner)
    if (session !== undefined)
      await this.dropObjects(session, { prepared: true, cursors: false, temp: false })
  }

  /**
   * Settings from a new connection's startup packet (lowercase names): applied when it first gets the session, and
   * what RESET returns to. A value PGlite refuses then fails its message with `STARTUP_SETTING_FAILED`.
   */
  presetSettings(owner: LockOwner, settings: ReadonlyMap<string, string>) {
    if (settings.size === 0)
      return
    const session = this.ownerSession(owner)
    for (const name of settings.keys()) {
      if (!isCustomSetting(name) || this.customSettings.has(name))
        continue
      if (this.customSettings.size < MAX_CUSTOM_SETTINGS)
        this.customSettings.add(name)
      else
        session.unscanned = true
    }
    session.settings = new Map([
      ...session.settings ?? [],
      ...settings,
    ])
    session.startup = new Map(settings)
    session.startupUnchecked = true
  }

  /** Whether `owner`'s startup settings have not reached PGlite yet (`applyStartup` checks them). */
  startupPending(owner: LockOwner) {
    return this.sessions.get(owner)?.startupUnchecked === true
  }

  /** Switches to the lock owner's session, so a startup setting PGlite refuses fails now (`STARTUP_SETTING_FAILED`). Caller holds the lock. */
  async applyStartup() {
    await this.switchSession()
  }

  /**
   * The `lock_timeout` or `statement_timeout` that ends `owner`'s wait for the lock, from its saved settings. Exact while
   * another connection holds the session: a switch reads the settings of the connection it replaces.
   */
  waitTimeout(owner: LockOwner): WaitTimeout | null {
    const settings = owner.kind === 'connection'
      ? this.sessions.get(owner)?.settings
      : undefined
    const value = (name: string) => settings?.get(name) ?? this.baseline?.get(name)
    return waitTimeout(value('lock_timeout'), value('statement_timeout'))
  }

  /**
   * Whether `borrower` may parse inside the owner's transaction as in its own session: every setting that changes what a
   * statement means (`PARSE_SETTINGS`, and any either side changed, startup values included) has the borrower's value,
   * and the owner holds no relation lock stronger than for DML (uncommitted DDL). Fail closed. Caller holds a loan, inside
   * its savepoint.
   */
  async parsesLikeOwner(borrower: LockOwner) {
    const owner = this.lock.owner
    const own = this.sessions.get(borrower)
    const lender = owner === null
      ? undefined
      : this.sessions.get(owner)
    const baseline = this.baseline
    if (owner === null || owner !== this.loaded || this.unknownSession || baseline === null || own?.unscanned === true || lender?.unscanned === true || lender?.touched === null)
      return false
    const names = new Set([
      ...PARSE_SETTINGS,
      ...[
        ...own?.settings?.keys() ?? [],
        ...lender?.settings?.keys() ?? [],
        ...lender?.touched ?? [],
      ].filter(name => !ignoredByParse(name)),
    ])
    const sql = snapshotSql(names, false)
    if (sql === null)
      return false
    const listed = [...names].filter(name => PLAIN_NAME.test(name)).map(name => `'${name}'`).join(', ')
    const response = await this.execInternal(simpleQuery([
      sql,
      // Three columns: `readSnapshot` reads only the two-column rows.
      `SELECT pg_catalog.lower(name), reset_val, NULL FROM pg_catalog.pg_settings WHERE pg_catalog.lower(name) IN (${listed})`,
      STRONG_RELATION_LOCK_SQL,
    ].join('; ')))
    if (readFinalStatus(response) !== TransactionStatus.InTransaction)
      return false
    const rows = dataRows(response) ?? []
    if (rows.find(row => row.length === 1)?.[0]?.toString('utf8') !== 'f')
      return false
    // A fresh session's value of a setting not set by the session: `baseline` holds only those it set.
    const defaults = new Map(rows.filter(row => row.length === 3).map(([name, value]) => [
      name?.toString('utf8'),
      value?.toString('utf8'),
    ]))
    const live = readSnapshot(response)
    return [...names].every((name) => {
      const custom = isCustomSetting(name)
      // An unknown custom setting reads as NULL: empty, as in a session that never set it.
      const current = live.get(name) ?? (custom
        ? ''
        : undefined)
      const expected = own?.settings?.get(name) ?? baseline.get(name) ?? defaults.get(name) ?? (custom
        ? ''
        : undefined)
      return current !== undefined && expected !== undefined && sameSetting(name, expected, current, baseline)
    })
  }

  query(sql: string) {
    return this.exec(simpleQuery(sql))
  }

  /** Runs `fn` while an internal owner holds the lock. An abort of `signal` while waiting rejects with `ABORTED`. */
  async runInternal<T>(kind: InternalOwnerKind, fn: () => Promise<T>, options: { signal?: AbortSignal } = {}): Promise<T> {
    const owner: LockOwner = { id: 0, kind, lastSql: kind }
    await this.lock.acquire(owner, { signal: options.signal })
    try {
      return await fn()
    }
    finally {
      this.lock.release(owner)
    }
  }

  /**
   * With `synchronous_commit = off` Postgres relies on its WAL writer process to flush commits within moments. PGlite has no
   * such process: without this, a killed server loses everything since it started.
   */
  async flushWal() {
    if (!this.dirty || this.flushing || this.engineExit !== null || (this.instance !== null && 'injected' in this.instance)) {
      return
    }
    this.flushing = true
    try {
      await this.runInternal('wal-flush', async () => {
        // Not `exec`: that would set `dirty` again.
        const response = await this.execRaw(simpleQuery(FLUSH_WAL_SQL))
        if (readFinalStatus(response, { rejectErrors: true }) !== TransactionStatus.Idle) {
          throw new SidegresError('INTERNAL_ERROR', 'Postgres did not complete the WAL flush')
        }
        this.dirty = false
      })
    }
    catch (error) {
      this.logger.error('WAL flush failed:', error)
    }
    finally {
      this.flushing = false
    }
  }

  /**
   * Undoes what the owner left in the session: its prepared statements, `WITH HOLD` cursors and temporary relations, and
   * its settings (e.g. `search_path` set by pg_dump). Another connection's stay.
   */
  async resetSession() {
    const owner = this.lock.owner
    const session = owner === null
      ? undefined
      : this.sessions.get(owner)
    if (owner?.kind === 'connection' && session !== undefined && (session.prepared.size > 0 || session.cursors.size > 0 || session.tempOids.size > 0)) {
      // The connection loaded keeps its settings: saved as on any switch.
      if (this.loaded !== owner) {
        await this.switchSession().catch((error: unknown) => {
          this.logger.debug(`[${ownerLabel(owner)}] session switch before its cleanup failed:`, error)
        })
      }
      // With the baseline identity, which may drop everything: a role it switched to may not own its temporary relations.
      await this.resetToBaseline()
      this.loaded = owner
      await this.dropObjects(session, { prepared: true, cursors: true, temp: true })
    }
    if (owner !== null)
      this.sessions.delete(owner)
    if (owner !== null && owner.kind === 'connection' && this.loaded !== owner)
      return
    this.dirty = true
    await this.execInternal(simpleQuery(this.sessionResetSql))
    this.loaded = null
  }

  /** Gives a transfer the raw PGlite. The caller must hold the lock as internal owner `transfer`. */
  async withInstance<T>(fn: (pglite: PGlite) => Promise<T>): Promise<T> {
    this.assertTransferOwner()
    const instance = this.current()
    if ('injected' in instance) {
      throw new SidegresError('INTERNAL_ERROR', 'Transfers are not available with an injected PGlite engine')
    }
    this.dirty = true
    // An internal owner's settings count as unknown: the next connection starts from a fresh session.
    await this.switchSession()
    try {
      return await fn(instance.pglite)
    }
    catch (error) {
      this.noteEngineExit(error)
      throw error
    }
  }

  /**
   * Closes the current PGlite and installs the one `open` returns, in this same object. The caller must hold the lock as
   * internal owner `transfer` or `reopen`. If `open` throws, the database has no instance until a later call succeeds.
   */
  async replaceInstance(open: () => Promise<PGliteInstance>): Promise<void> {
    if (this.lock.owner?.kind !== 'transfer' && this.lock.owner?.kind !== 'reopen')
      throw new SidegresError('INTERNAL_ERROR', 'Replacing the engine requires the lock as internal owner transfer or reopen')
    const old = this.instance
    if (old && !old.pglite.closed) {
      await old.pglite.close()
    }
    this.instance = null
    this.stackOverflows = 0
    this.dirty = false
    this.loaded = null
    this.unknownSession = false
    this.baseline = null
    this.forgetStatements()
    this.objectOwners.prepared.clear()
    this.objectOwners.cursors.clear()
    const next = await open()
    if (this.closed) {
      await next.pglite.close()
      throw new SidegresError('INTERNAL_ERROR', 'The database was closed while its instance was replaced')
    }
    this.instance = next
  }

  /**
   * Opens the engine `open` returns in place of one that exited, in this same object. Waits for the lock; calls fail with
   * the exit until the new engine is open. If `open` throws, they keep failing.
   */
  async recover(open: () => Promise<PGliteInstance>): Promise<void> {
    // The dropped connections cannot end their loans in the dead engine; a stale one would block the owner forever.
    this.lock.endAnyBorrow()
    await this.runInternal('transfer', async () => {
      if (this.engineExit === null || this.closed) {
        return
      }
      // An exited engine cannot run its shutdown.
      this.instance = null
      this.skippingToSync = false
      this.dirty = false
      // Closed meanwhile: the new engine closes again (a failure keeps the storage lease).
      const opening = open().then(async (next) => {
        if (!this.closed)
          return next
        await next.pglite.close().catch((error: unknown) => {
          this.retainStorageLease(new EngineDisposalError(error))
        })
        return null
      })
      this.reopening = opening
      let next: PGliteInstance | null
      try {
        next = await opening
      }
      finally {
        this.reopening = null
      }
      if (next === null)
        throw new SidegresError('INTERNAL_ERROR', 'The database was closed while it was reopened')
      this.instance = next
      this.stackOverflows = 0
      this.engineExit = null
      // A fresh session: no settings or protocol statements of anyone.
      this.loaded = null
      this.unknownSession = false
      this.forgetStatements()
      this.objectOwners.prepared.clear()
      this.objectOwners.cursors.clear()
    })
  }

  async close() {
    this.closed = true
    for (const timer of this.timers) {
      this.clock.clearTimeout(timer)
    }
    this.timers.clear()
    this.lock.close()
    // An engine `recover` is opening: closed again once open, before the lease may go.
    await this.reopening?.catch(() => {})
    const instance = this.instance
    // An exited engine cannot run its shutdown.
    if (instance && !instance.pglite.closed && this.engineExit === null) {
      await instance.pglite.close()
    }
    this.instance = null
    if (this.disposalFailure !== null) {
      throw this.disposalFailure
    }
  }

  /**
   * A query of our own (session settings and objects): an engine exit is noted like for client messages, but the
   * lost-answer recovery and the skip-to-Sync tracking are for client messages only. No answer: the engine is gone.
   */
  private async execInternal(message: Uint8Array): Promise<Buffer> {
    let response: Buffer
    try {
      response = await this.execInstance(message)
    }
    catch (error) {
      this.noteEngineExit(error)
      throw error
    }
    if (lastBackendMessageType(response) !== byte(BackendMessageType.ReadyForQuery))
      throw this.engineExited(null)
    return response
  }

  private async execRaw(message: Uint8Array): Promise<Buffer> {
    const handlers = readErrorHandlers(this.current().pglite)
    let response: Buffer
    try {
      response = await this.execInstance(message)
    }
    catch (error) {
      this.noteEngineExit(error)
      throw error
    }
    const type = message[0] ?? 0
    const batchEnd = BATCH_END_TYPES.has(type)
    if (!this.answered(type, response)) {
      return Buffer.concat([response, await this.recoverLostAnswer(batchEnd, handlers, portalRun(message))])
    }
    if (batchEnd) {
      this.skippingToSync = false
    }
    else if (EXTENDED_ANSWERED_TYPES.has(type) && hasErrorResponse(response)) {
      this.skippingToSync = true
    }
    return response
  }

  /** Whether `response` ends the way Postgres ends its answer to a message of `type`. */
  private answered(type: number, response: Buffer) {
    if (BATCH_END_TYPES.has(type)) {
      return lastBackendMessageType(response) === byte(BackendMessageType.ReadyForQuery)
    }
    if (!EXTENDED_ANSWERED_TYPES.has(type) || this.skippingToSync) {
      return true
    }
    return type === byte(FrontendMessageType.Execute)
      ? EXECUTE_ENDS.has(lastBackendMessageType(response) ?? 0)
      : response.length > 0
  }

  /**
   * A message Postgres always answers got nothing or only part of its answer. An exit inside PGlite is often swallowed: from then on every call
   * returns nothing. Otherwise PGlite swallowed an exception, and a statement that fails in the raw parser makes
   * Postgres run its error recovery. Its ErrorResponse, turned into 54001, answers the message; an extended message gets it without ReadyForQuery, and the caller skips to the next Sync.
   * `handlers`: the error handlers from before the message, put back first after a stack overflow so the raised error lands in PostgresMain.
   */
  private async recoverLostAnswer(batchEnd: boolean, handlers: ErrorHandlers | null, portalName: string | null) {
    const overflowed = handlers !== null && restoreAfterStackOverflow(this.current().pglite, handlers)
    let answer: Buffer
    try {
      answer = await this.execInstance(simpleQuery(LOST_PROBE_SQL))
    }
    catch (error) {
      this.noteEngineExit(error)
      throw error
    }
    const status = readFinalStatus(answer)
    if (status === null || readErrorFields(answer)?.code !== SYNTAX_ERROR) {
      throw this.engineExited(null, undefined, 'lostAnswer')
    }
    if (portalName !== null) {
      let portal: Buffer
      try {
        portal = await this.execInstance(portalProbe(portalName))
      }
      catch (error) {
        this.noteEngineExit(error)
        throw error
      }
      if (readFinalStatus(portal) === null || readErrorFields(portal)?.code === ACTIVE_PORTAL_ERROR) {
        this.logger.warn('A statement ran out of stack while its portal ran; Postgres cannot drop that portal any more')
        throw this.engineExited(null, undefined, 'lostAnswer')
      }
    }
    this.skippingToSync = false
    if (overflowed)
      this.countStackOverflow()
    else
      this.logger.warn('PGlite answered a message with nothing; the statement failed without an error (most likely out of stack)')
    return batchEnd
      ? Buffer.concat([
          LOST_ERROR,
          readyForQuery(status),
        ])
      : LOST_ERROR
  }

  private countStackOverflow() {
    this.stackOverflows++
    this.logger.warn(`A statement ran out of stack and failed with 54001 (${this.stackOverflows} since the engine was opened)`)
    if (this.stackOverflows === this.stackOverflowLimit)
      this.onStackOverflows?.()
  }

  private noteEngineExit(error: unknown) {
    const exit = engineExitSchema.safeParse(error)
    if (exit.success) {
      this.engineExited(exit.data.status ?? null, error)
    }
  }

  private engineExited(status: number | null, cause?: unknown, kind: EngineExitKind = 'exit') {
    if (this.engineExit === null) {
      const reason = status === null
        ? ''
        : ` (exit status ${status})`
      const explanation = this.explainExit?.() ?? null
      this.engineExit = new SidegresError('PGLITE_EXITED', `PGlite stopped${reason}; ${explanation?.text ?? 'the database cannot run queries any more'}`, {
        cause,
        ...(explanation === null
          ? {}
          : {
              details: { sqlState: explanation.sqlState },
            }),
      })
      this.onEngineExit?.(this.engineExit, kind)
    }
    return this.engineExit
  }

  private async execInstance(message: Uint8Array): Promise<Buffer> {
    const instance = this.current()
    if ('injected' in instance) {
      return Buffer.from(await instance.pglite.execProtocolRaw(message, EXEC_OPTIONS))
    }

    // The non-streaming API retains parsed messages. Streaming gives us borrowed WASM bytes.
    const limit = this.maxResultBytes
    const chunks: Buffer[] = []
    let total = 0
    let tail = Buffer.alloc(0)
    await instance.pglite.execProtocolRawStream(message, {
      ...EXEC_OPTIONS,
      onRawData: (bytes) => {
        total += bytes.length
        // A ReadyForQuery may span chunks: keep the last bytes of every chunk.
        tail = Buffer.concat([
          tail,
          bytes.subarray(-READY_FOR_QUERY_BYTES),
        ]).subarray(-READY_FOR_QUERY_BYTES)
        if (total <= limit) {
          chunks.push(Buffer.from(bytes))
          return
        }
        chunks.length = 0
      },
    })
    if (total > limit) {
      throw new ResultTooLargeError(total, limit, readFinalStatus(tail))
    }
    const first = chunks[0]
    return first && chunks.length === 1
      ? first
      : Buffer.concat(chunks)
  }

  /** Marks the owner's settings as possibly changed by `message` (a borrower changes the owner's session). */
  private noteSessionEffects(message: Uint8Array) {
    const owner = this.lock.owner
    if (owner === null || owner.kind !== 'connection')
      return
    const statement = messageStatement(message)
    if (statement === null)
      return
    if ('bind' in statement) {
      const names = this.statementEffects(statement.bind)
      if (names !== undefined)
        this.touch(owner, names)
      return
    }
    const effects = sessionEffects(statement.sql)
    // A custom name past the registry: no snapshot reads it, so the session gets a full reset (fail closed).
    let dropped = false
    for (const name of effects.known ?? []) {
      if (!isCustomSetting(name) || this.customSettings.has(name))
        continue
      if (this.customSettings.size < MAX_CUSTOM_SETTINGS)
        this.customSettings.add(name)
      else
        dropped = true
    }
    const names = effects.known === null || dropped
      ? UNSCANNED
      : effects.names
    if (statement.statement !== undefined) {
      // Only a successful Close removes a name: a re-Parse may fail and leave the old statement in place.
      const name = statement.statement
      const stored = this.statementEffects(name)
      if (!effects.changes)
        return
      if (this.changingStatements.has(name) || this.changingStatements.size < MAX_CHANGING_STATEMENTS) {
        this.changingStatements.set(name, stored === undefined
          ? names
          : mergeEffects(stored, names))
      }
      else if (this.untrackedStatements.size < MAX_UNTRACKED_STATEMENTS) {
        this.untrackedStatements.add(name)
      }
      else {
        this.untrackedLost = true
      }
    }
    if (effects.changes)
      this.touch(owner, names)
  }

  private touch(owner: LockOwner, names: readonly string[] | null | typeof UNSCANNED) {
    const session = this.ownerSession(owner)
    if (names === UNSCANNED)
      session.unscanned = true
    if (names === null || names === UNSCANNED)
      session.touched = null
    else
      names.forEach(name => session.touched?.add(name))
  }

  private ownerSession(owner: LockOwner) {
    let session = this.sessions.get(owner)
    if (session === undefined) {
      session = {
        touched: new Set(),
        settings: null,
        prepared: new Set(),
        cursors: new Set(),
        tempOids: new Set(),
        unscanned: false,
        startup: null,
        startupUnchecked: false,
      }
      this.sessions.set(owner, session)
    }
    return session
  }

  /**
   * On a new owner: saves the settings of the connection before (only those it may have changed), then switches the
   * session to the new owner's settings. An internal owner gets a fresh session, and leaves an unknown one. Best effort:
   * a failure is logged.
   */
  private async switchSession() {
    const owner = this.lock.owner
    if (owner === null || (owner === this.loaded && !this.unknownSession) || owner.kind === 'wal-flush')
      return
    const previous = this.loaded
    const unknown = this.unknownSession
    this.loaded = owner
    try {
      await this.switchFrom(previous, unknown, owner)
      const session = owner.kind === 'connection'
        ? this.sessions.get(owner)
        : undefined
      if (session !== undefined)
        session.startupUnchecked = false
    }
    catch (error) {
      // Fail closed: the message fails rather than run with another owner's settings (or role); the next switch starts fresh.
      this.loaded = null
      this.unknownSession = true
      throw error
    }
  }

  private async switchFrom(previous: LockOwner | null, unknown: boolean, owner: LockOwner) {
    // An internal owner on a fresh session sends nothing (an export leaves the live session alone).
    if (previous === null && !unknown && owner.kind !== 'connection')
      return
    if (previous === null && !unknown && this.baseline === null)
      this.baseline = await this.readSettings([], true)
    const target = owner.kind === 'connection'
      ? this.sessions.get(owner)?.settings ?? null
      : null
    const leaving = previous?.kind === 'connection'
      ? this.sessions.get(previous)
      : undefined
    const unscanned = leaving?.unscanned === true
    if (previous !== null && !unknown && !unscanned && await this.readAndSwitch(previous, owner, target))
      return
    const current = unknown
      ? undefined
      : previous === null
        ? null
        : await this.savedSettings(previous)
    if (leaving !== undefined)
      leaving.unscanned = false
    if (current === undefined || this.baseline === null || unscanned) {
      await this.resetToBaseline()
      if (target !== null)
        await this.restoreSettings(owner, target)
      return
    }
    const statements = switchStatements(current, target, this.baseline)
    if (statements.length === 0)
      return
    const response = await this.execInternal(simpleQuery(statements.map(statement => statement.sql).join('; ')))
    if (readFinalStatus(response, { rejectErrors: true }) === TransactionStatus.Idle)
      return
    await this.resetToBaseline()
    if (target !== null)
      await this.restoreSettings(owner, target)
  }

  /**
   * The common case in one round trip: `previous` changed known settings. Reads them, then switches each to `owner`'s
   * value (`target`) or back. `false`: not this case, nothing ran. A failed switch ends in a fresh session with `target` restored.
   */
  private async readAndSwitch(previous: LockOwner, owner: LockOwner, target: SessionSettings | null) {
    const session = previous.kind === 'connection'
      ? this.sessions.get(previous)
      : undefined
    const touched = session?.touched
    const baseline = this.baseline
    if (session === undefined || touched === null || touched === undefined || touched.size === 0 || baseline === null)
      return false
    const snapshot = snapshotSql(touched, false)
    if (snapshot === null)
      return false
    const unread = new Map(session.settings ?? [])
    touched.forEach(name => unread.set(name, UNREAD))
    const statements = switchStatements(unread, target, baseline)
    const response = await this.execInternal(simpleQuery([
      snapshot,
      ...statements.map(statement => statement.sql),
    ].join('; ')))
    session.settings = mergeSettings(session.settings, readSnapshot(response), touched, baseline)
    session.touched = new Set()
    if (readFinalStatus(response, { rejectErrors: true }) !== TransactionStatus.Idle) {
      await this.resetToBaseline()
      if (target !== null)
        await this.restoreSettings(owner, target)
    }
    return true
  }

  /** The settings `owner` left in the session; `undefined` when unknown (an internal owner). */
  private async savedSettings(owner: LockOwner): Promise<SessionSettings | null | undefined> {
    if (owner.kind !== 'connection')
      return undefined
    const session = this.sessions.get(owner)
    if (session === undefined)
      return null
    const baseline = this.baseline
    if (baseline === null)
      return undefined
    if (session.touched === null) {
      const names = [
        ...baseline.keys(),
        ...this.customSettings,
        ...session.settings?.keys() ?? [],
      ]
      session.settings = changedSettings(await this.readSettings(names, true), baseline)
    }
    else if (session.touched.size > 0) {
      session.settings = mergeSettings(session.settings, await this.readSettings(session.touched, false), session.touched, baseline)
    }
    session.touched = new Set()
    return session.settings
  }

  private async readSettings(names: Iterable<string>, all: boolean) {
    const sql = snapshotSql(all
      ? [
          ...this.customSettings,
          ...names,
        ]
      : names, all)
    return sql === null
      ? new Map<string, string>()
      : readSnapshot(await this.execInternal(simpleQuery(sql)))
  }

  private async resetToBaseline() {
    const response = await this.execInternal(simpleQuery(this.sessionResetSql))
    if (readFinalStatus(response, { rejectErrors: true }) !== TransactionStatus.Idle)
      throw new SidegresError('INTERNAL_ERROR', 'Postgres did not reset the session settings')
    this.unknownSession = false
    this.baseline ??= await this.readSettings([], true)
  }

  /**
   * From a fresh session, one setting at a time: one that fails keeps the default. A role or session authorization
   * that fails (dropped) fails the message instead: the connection must not go on as the superuser.
   */
  private async restoreSettings(owner: LockOwner, settings: SessionSettings) {
    for (const statement of restoreStatements(settings)) {
      const response = await this.execInternal(simpleQuery(statement.sql))
      if (readFinalStatus(response, { rejectErrors: true }) === TransactionStatus.Idle)
        continue
      if (statement.name === 'role' || statement.name === 'session_authorization') {
        const what = `${statement.name === 'role'
          ? 'role'
          : 'session authorization'} ${settings.get(statement.name) ?? ''}`
        this.logger.warn(`[${ownerLabel(owner)}] could not restore its ${escapeControl(what)}; its statements fail until it reconnects`)
        throw new SidegresError('SESSION_RESTORE_FAILED', `could not restore the ${what} of this connection (dropped?); reconnect`)
      }
      const session = owner.kind === 'connection'
        ? this.sessions.get(owner)
        : undefined
      if (session?.startupUnchecked === true && session.startup?.has(statement.name) === true) {
        // Dropped, so the cleanup after the connection ends can switch to it.
        session.settings = withoutSetting(session.settings, statement.name)
        session.startup = withoutSetting(session.startup, statement.name)
        // Only the first refusal ends the connection; the cleanup after it restores what it can.
        session.startupUnchecked = false
        const error = readErrorFields(response)
        throw new SidegresError('STARTUP_SETTING_FAILED', error?.message ?? `invalid value for parameter "${statement.name}"`, {
          details: { sqlState: error?.code ?? '22023' },
        })
      }
      this.logger.warn(`[${ownerLabel(owner)}] could not restore its session setting ${statement.name}; it has the default value now`)
    }
  }

  private current() {
    if (this.engineExit !== null) {
      throw this.engineExit
    }
    if (this.instance === null || this.closed) {
      throw new SidegresError('INTERNAL_ERROR', this.closed
        ? 'The database is closed'
        : 'The database has no open instance')
    }
    return this.instance
  }

  private assertTransferOwner() {
    if (this.lock.owner?.kind !== 'transfer') {
      throw new SidegresError('INTERNAL_ERROR', 'Raw database access requires the lock as internal owner transfer')
    }
  }

  /** Fixed-rate repetition like `setInterval`, built on the injected `setTimeout`. */
  private every(ms: number, task: () => void) {
    if (this.closed) {
      return
    }
    const timer = this.clock.setTimeout(() => {
      this.timers.delete(timer)
      this.every(ms, task)
      task()
    }, ms)
    timer.unref()
    this.timers.add(timer)
  }
}
