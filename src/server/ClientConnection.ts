import type net from 'node:net'
import type { Clock, Database, TimerHandle } from '../database/index.ts'
import type { Logger } from '../logger.ts'
import type { BorrowSql, ConnectionSharing, LoanKind, ShadowDatabases, TransactionControl, TransactionSharing } from '../prisma/index.ts'
import type { Frame, FrontendMessage, TransactionStatusCode } from '../protocol/index.ts'
import type { AdvisoryCall, AdvisoryExpressionCall, Mode, ResultFormats } from './advisoryLocks.ts'
import type { ConnectionInfo, ConnectionRegistry, RegisteredConnection } from './ConnectionRegistry.ts'
import type { UnsupportedCopy } from './copyGuard.ts'
import type { FrameBudget } from './FrameBudget.ts'
import type { IdleTimeoutChange, IdleTimeoutSetting, IdleTimeoutStatement } from './idleTimeouts.ts'
import type { ListenOp } from './listenChannels.ts'
import type { SavepointOp } from './savepoints.ts'
import type { SnapshotEffect } from './snapshotStatements.ts'
import { Buffer } from 'node:buffer'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { inspect } from 'node:util'
import { z } from 'zod'
import { ResultTooLargeError } from '../database/index.ts'
import { defaultsReset } from '../database/sessionSettings.ts'
import { MAIN_DATABASE_NAME } from '../defaults.ts'
import { SidegresError } from '../errors.ts'
import { logsDebug } from '../logger.ts'
import { classifyBorrowSql, SHADOW_LIMIT_ERROR_CODE } from '../prisma/index.ts'
import {
  authenticationOk,
  backendKeyData,
  BackendMessageType,
  commandComplete,
  commandTags,
  cstr,
  dataRows,
  endsBatch,
  errorResponse,
  filterNotifications,
  FrameReader,
  FrontendMessageType,
  hasBackendMessage,
  hasErrorResponse,
  message,
  negotiateProtocolVersion,
  noticeResponse,
  overwriteFinalStatus,
  parameterStatus,
  parseFrontendMessage,
  PROTOCOL_LATEST_MINOR,
  PROTOCOL_MAJOR,
  readFinalStatus,
  readyForQuery,
  simpleQuery,
  sslNotSupported,
  sync,
  TARGET_STATEMENT,
  TransactionStatus,
  withoutReadyForQuery,
} from '../protocol/index.ts'
import { quoteIdent } from '../sql/identifiers.ts'
import { callsAdvisoryElsewhere, SHARED_ADVISORY_WARNING } from './advisoryGuard.ts'
import { advisoryKey, advisoryKeysQuery, AdvisoryLocks, notHeldWarning, parameterDescription, parseAdvisoryCalls, parseAdvisoryExpressionCall, readBind, readInteger, resultFormats, resultRows, rowDescription } from './advisoryLocks.ts'
import { ADMIN_SHUTDOWN_SQLSTATE } from './ConnectionRegistry.ts'
import { findUnsupportedConversion } from './conversionGuard.ts'
import { findUnsupportedCopy, findUnsupportedCopyEncoding } from './copyGuard.ts'
import { CREATE_DATABASE_ERROR, createsDatabase } from './databaseGuard.ts'
import { idleTimeoutChanges, parseIdleTimeoutStatement, readIdleTimeout, showResponse } from './idleTimeouts.ts'
import { ListenChannels, listenStatements } from './listenChannels.ts'
import { findLowLevelObject } from './lowLevelGuard.ts'
import { connectLine, queryLine, QueryTracker, shortSql } from './queryLog.ts'
import { completedStatements, hasSavepointTag, savepointPlan, SavepointStack } from './savepoints.ts'
import { findRefusedSetting, isSupportedClientEncoding } from './settingsGuard.ts'
import { usesSynchronizedSnapshot } from './snapshotGuard.ts'
import { snapshotEffect } from './snapshotStatements.ts'
import { readStartupSettings } from './startupSettings.ts'
import { StatementNamespace } from './StatementNamespace.ts'
import { changesSubscription, SUBSCRIPTION_ERROR } from './subscriptionGuard.ts'

const SLOW_LOCK_WAIT_MS = 3000
/** How long a terminated peer may take to read its pending output and the FATAL error. */
export const TERMINATE_GRACE_MS = 1000
/** Like Postgres `authentication_timeout` (60 s there): a client that never finishes startup is dropped. */
export const STARTUP_TIMEOUT_MS = 10_000
export const TOO_MANY_CLIENTS_SQLSTATE = '53300'
export const PROGRAM_LIMIT_EXCEEDED_SQLSTATE = '54000'
export const TOO_MANY_CLIENTS_MESSAGE = 'sorry, too many clients already'
const MAX_LOGGED_SQL_LENGTH = 150
const MAX_QUEUED_CHUNKS = 64
/** A message that stops arriving halfway holds frame budget: the connection is ended after this long without data. */
export const PARTIAL_FRAME_TIMEOUT_MS = 30_000
/** How long the oldest unfinished message over the frame budget may hold back other connections, data or not. */
export const OVER_BUDGET_TIMEOUT_MS = 30_000
const UNSUPPORTED_COPY_ERRORS: Record<UnsupportedCopy, string> = {
  stdin: 'COPY FROM STDIN is not supported over the wire. Use `pg_dump --inserts`, or `sidegres import`.',
  program: 'COPY FROM PROGRAM and COPY TO PROGRAM are not supported: PGlite cannot run programs.',
}
const FEATURE_NOT_SUPPORTED = '0A000'
/** Wraps the evaluation of advisory keys inside a transaction. */
const KEY_SAVEPOINT = 'sidegres_advisory_keys'
const SNAPSHOT_ERROR = 'parallel pg_dump (-j) is not supported: sidegres has a single session; use -j 1 or `sidegres export`'

/** A dollar-quote tag that closes only after `text`: not inside it, and not across its end. */
function dollarTag(text: string, base: string) {
  let tag = `$${base}$`
  for (let count = 0; `${text}${tag}`.indexOf(tag) !== text.length; count++)
    tag = `$${base}${count}$`
  return tag
}

/** A Query that makes Postgres fail with `text`, as if the refused statement had failed. */
function refusalQuery(text: string, code = FEATURE_NOT_SUPPORTED, hint?: string) {
  const message = dollarTag(text, 'refusal')
  const hintTag = dollarTag(hint ?? '', 'hint')
  const hintClause = hint === undefined
    ? ''
    : `, HINT = ${hintTag}${hint}${hintTag}`
  const body = `BEGIN RAISE EXCEPTION USING ERRCODE = '${code}', MESSAGE = ${message}${text}${message}${hintClause}; END`
  const block = dollarTag(body, 'block')
  return parseFrontendMessage(simpleQuery(`DO ${block}${body}${block}`))
}
const QUERY_CANCELED = '57014'
const LOCK_NOT_AVAILABLE = '55P03'

/** Keys Postgres accepts for the call: in range, unless one is NULL (the call then answers NULL). */
function validKeys(call: AdvisoryCall, values: Array<bigint | null>) {
  const known = values.filter(value => value !== null)
  return call.fn.operation === 'unlock_all' || known.length !== values.length || advisoryKey(known) !== null
}

/** Why a statement may not reach PGlite: it would stop or wedge the engine, or cannot work in a single session. */
function findRefusal(sql: string): string | null {
  const copy = findUnsupportedCopy(sql)
  if (copy !== null)
    return UNSUPPORTED_COPY_ERRORS[copy]
  if (createsDatabase(sql))
    return CREATE_DATABASE_ERROR
  if (changesSubscription(sql))
    return SUBSCRIPTION_ERROR
  const lowLevel = findLowLevelObject(sql)
  if (lowLevel !== null)
    return lowLevel
  const copyEncoding = findUnsupportedCopyEncoding(sql)
  if (copyEncoding !== null) {
    return `COPY with ENCODING ${copyEncoding === ''
      ? ''
      : `"${copyEncoding}" `}is not supported: PGlite cannot run encoding conversions, and trying stops its engine (only UTF8 and SQL_ASCII work)`
  }
  const refused = findRefusedSetting(sql) ?? findUnsupportedConversion(sql)
  if (refused !== null)
    return refused
  return usesSynchronizedSnapshot(sql)
    ? SNAPSHOT_ERROR
    : null
}
/** Messages that run nothing: a batch of only these may end in PGlite before the client's Sync. */
function isMetadataMessage(msg: FrontendMessage) {
  switch (msg.type) {
    case FrontendMessageType.Parse:
    case FrontendMessageType.Flush:
      return true
    case FrontendMessageType.Describe:
    case FrontendMessageType.Close:
      return msg.target === TARGET_STATEMENT
    default:
      return false
  }
}
/** Unnamed Parse that always fails: aborts a half-sent batch's implicit transaction, which its Sync would commit. */
const ABORT_BATCH = message(FrontendMessageType.Parse, cstr(''), cstr('sidegres: abort unfinished batch'), Buffer.from([0, 0]))
/** Statements that may change savepoints: only these are read for them. */
const SAVEPOINT_WORDS = /\b(?:savepoint|release|rollback|commit|end|abort)\b/i
const CLIENT_GONE_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'ECONNABORTED',
])
const errnoCode = z.object({
  code: z.string(),
})
const engineErrorDetails = z.object({
  sqlState: z.string().regex(/^[0-9A-Z]{5}$/),
})

/** A startup setting PGlite refused on the connection's first statement: Postgres's FATAL for it. */
function startupRefusal(error: unknown): { code: string, text: string } | null {
  if (!(error instanceof SidegresError) || error.code !== 'STARTUP_SETTING_FAILED')
    return null
  const details = engineErrorDetails.safeParse(error.details)
  return {
    code: details.success
      ? details.data.sqlState
      : '22023',
    text: error.message,
  }
}

interface ExecutionResult {
  /** `null`: the batch is not finished, the client has not been told ReadyForQuery yet. */
  status: TransactionStatusCode | null
  failed: boolean
}

export interface ClientConnectionDeps {
  socket: net.Socket
  database: Database
  sharing: TransactionSharing
  shadow: ShadowDatabases
  registry: ConnectionRegistry
  /** Connections past their startup packet; one more gets FATAL `53300`. Unset = no limit. */
  maxConnections?: number
  mainDatabaseAliases?: ReadonlySet<string>
  serverParams: Readonly<Record<string, string>>
  logger: Logger
  /** Monotonic time for wait diagnostics, timer for the terminate grace period. */
  clock: Clock
  /** Shared by all connections of a server. */
  frameBudget: FrameBudget
  /** Advisory locks of the main database, held per connection. */
  advisoryLocks?: AdvisoryLocks
  /** `LISTEN` channels of the main database, per connection. */
  listenChannels?: ListenChannels
}

/** Cheap test before lexing a statement for `listenStatements`. */
const MAY_LISTEN = /\b(?:un)?listen\b|\bdiscard\b/i

/** `sql`: the statement as the query log shows it. */
interface AdvisoryStatement { calls: AdvisoryCall[], sql: string }
/** `values`: the key values of each call. */
interface AdvisoryPortal { calls: AdvisoryCall[], values: Array<Array<bigint | null>>, binary: ResultFormats, sql: string }
/** `notices`: of calls before the failing one, sent ahead of the error like Postgres. */
interface AdvisoryFailure { text: string, code: string, hint?: string, notices?: Buffer[] }

const INVALID_TEXT_REPRESENTATION = '22P02'
const DEADLOCK_DETECTED = '40P01'
const OUT_OF_MEMORY = '53200'
/** Like Postgres `deadlock_timeout`: how often a waiting advisory lock checks for a deadlock. */
export const DEADLOCK_CHECK_MS = 1000
const NUMERIC_VALUE_OUT_OF_RANGE = '22003'
const IN_FAILED_SQL_TRANSACTION = '25P02'
const INVALID_PARAMETER_VALUE = '22023'
const IDLE_IN_TRANSACTION_TIMEOUT = '25P03'
const IDLE_SESSION_TIMEOUT = '57P05'

/** A single client connection. Processes its messages strictly in order. */
export class ClientConnection implements RegisteredConnection {
  readonly id: number
  readonly kind = 'connection'
  lastSql = ''
  /** `lastSql` for log lines: redacted from the original text, where a line comment still ends at its newline. */
  loggedSql = ''
  private readonly socket: net.Socket
  private readonly mainDb: Database
  private readonly mainDatabaseAliases: ReadonlySet<string> | undefined
  private readonly shadow: ShadowDatabases
  private readonly registry: ConnectionRegistry
  private readonly maxConnections: number
  private readonly serverParams: Readonly<Record<string, string>>
  private readonly logger: Logger
  private readonly clock: Clock
  private readonly connectedAt = Date.now()
  private readonly frames = new FrameReader()
  private readonly statements: StatementNamespace
  private readonly queries = new QueryTracker()
  private readonly sharing: ConnectionSharing
  private readonly lifetime = new AbortController()
  /** Decode one chunk at a time so a pipeline does not create a task per frame. */
  private queue: Promise<void> = Promise.resolve()
  private queuedChunks = 0
  private queuedBytes = 0
  private inputPaused = false
  private budgetPaused = false
  private socketPaused = false
  private partialFrameTimer: TimerHandle | null = null
  private overBudgetTimer: TimerHandle | null = null
  private readonly secretKey = randomBytes(4)
  /** Set while a message waits for the database lock: a CancelRequest aborts it. */
  private cancelWait: AbortController | null = null
  /** Nothing of the extended batch is pending in PGlite (cancelled before it got there, or its metadata-only part synced there): its Sync is answered here. */
  private syncAnsweredHere = false
  private readonly frameBudget: FrameBudget
  private readonly advisoryLocks: AdvisoryLocks
  private readonly mainListenChannels: ListenChannels
  /** A shadow database has a PGlite of its own. */
  private readonly ownListenChannels = new ListenChannels()
  /** An `UNLISTEN` of this connection ended channels other connections listen to: listen again once idle. */
  private relistenPending = false
  /** `LISTEN`/`UNLISTEN` of the open (implicit or explicit) transaction: they take effect at its commit. */
  private pendingListenOps: ListenOp[] = []
  /** An error since the last ReadyForQuery: an implicit transaction is rolled back. */
  private listenBatchFailed = false
  /** Advisory statements and portals answered here; PGlite never sees them. */
  private readonly advisoryStatements = new Map<string, AdvisoryStatement>()
  private readonly advisoryPortals = new Map<string, AdvisoryPortal>()
  /** Transaction-level advisory locks by savepoint depth, and the savepoint statements and portals of the batch. */
  private readonly savepoints = new SavepointStack<{ key: string, mode: Mode }>()
  private readonly savepointStatements = new Map<string, SavepointOp>()
  private readonly savepointPortals = new Map<string, SavepointOp>()
  /** The current extended batch has advisory messages answered here. */
  private advisoryBatch = false
  /** Warned once that an advisory call runs in the shared session. */
  private warnedSharedAdvisory = false
  private closed = false
  private sessionAbandoned = false
  private usedDatabase = false
  private closing: Promise<void> | null = null
  private db: Database | null = null
  /** The shadow database belongs to this connection alone. */
  private ownsDb = false
  /** Set at startup, before a shadow database is created: a queued shadow connection is no main one. */
  private database: 'main' | 'shadow' = 'main'
  private applicationName = ''
  private transactionStatus: TransactionStatusCode = TransactionStatus.Idle
  private awaitingSync = false
  /** A message of the current extended batch reached PGlite. */
  private batchInDatabase = false
  /** Only Parse, Describe and Close of statements, and Flush, of the current extended batch reached PGlite. */
  private metadataBatch = true
  /** The real unnamed portal (not renamed: borrowing off) is suspended in the open transaction; a simple query would drop it. */
  private unnamedPortalSuspended = false
  /** The open transaction took its snapshot: a metadata loan's catalog reads can no longer be its first. */
  private snapshotTaken = false
  private startupTimer: TimerHandle | null
  /** Idle timeouts in ms (0: off), timed here and never sent to PGlite. */
  private readonly idleTimeouts: Record<IdleTimeoutSetting, number> = {
    idle_in_transaction_session_timeout: 0,
    idle_session_timeout: 0,
  }

  /** What RESET returns to: the startup packet's values, else 0. */
  private readonly idleTimeoutDefaults: Record<IdleTimeoutSetting, number> = {
    idle_in_transaction_session_timeout: 0,
    idle_session_timeout: 0,
  }

  private idleTimer: TimerHandle | null = null
  /** The last message ended a batch: the client got its ReadyForQuery and may now be idle. */
  private betweenBatches = true

  constructor(deps: ClientConnectionDeps) {
    this.id = deps.registry.nextId()
    this.socket = deps.socket
    this.mainDb = deps.database
    this.mainDatabaseAliases = deps.mainDatabaseAliases
    this.shadow = deps.shadow
    this.registry = deps.registry
    this.maxConnections = deps.maxConnections ?? Number.POSITIVE_INFINITY
    this.serverParams = deps.serverParams
    this.logger = deps.logger
    this.clock = deps.clock
    this.frameBudget = deps.frameBudget
    this.frameBudget.onBlocking(this, () => this.armOverBudgetTimer())
    this.advisoryLocks = deps.advisoryLocks ?? new AdvisoryLocks()
    this.mainListenChannels = deps.listenChannels ?? new ListenChannels()
    this.statements = new StatementNamespace(this.id)
    this.sharing = deps.sharing.forConnection(this)
    this.registry.add(this)
    this.startupTimer = this.clock.setTimeout(() => this.startupTimedOut(), STARTUP_TIMEOUT_MS)
    this.startupTimer.unref()
    const socket = deps.socket
    socket.setNoDelay(true)
    socket.on('data', chunk => this.onData(chunk))
    socket.on('error', (error) => {
      // A client going away is routine; anything else (EINVAL on a write, for one) loses its answer.
      if (CLIENT_GONE_CODES.has(errnoCode.safeParse(error).data?.code ?? ''))
        this.log('socket error', error.message)
      else
        this.logger.warn(`[#${this.id}] socket error, closing the connection:`, error.message)
      void this.close()
    })
    socket.on('close', () => void this.close())
  }

  info(): ConnectionInfo {
    return {
      id: this.id,
      applicationName: this.applicationName,
      database: this.database,
      transactionStatus: this.transactionStatus,
      connectedAt: this.connectedAt,
      lastSql: this.lastSql,
      isBorrowing: this.sharing.isBorrowing,
    }
  }

  lockTimedOut(heldMs: number, role?: 'borrower') {
    const detail = role === 'borrower'
      ? `the owner of the borrowed transaction held the database lock for ${Math.round(heldMs)} ms while other connections waited`
      : `held the database lock for ${Math.round(heldMs)} ms while other connections waited`
    this.logger.warn(`[#${this.id}] lock timeout: ${detail}, closing connection: ${this.loggedSql}`)
    void this.terminate(ADMIN_SHUTDOWN_SQLSTATE, `terminating connection: ${detail} (lock timeout)`).catch((error: unknown) => {
      this.logger.error(`[#${this.id}] could not terminate connection:`, error)
    })
  }

  abandonSession() {
    this.sessionAbandoned = true
  }

  cancel(secretKey: Buffer) {
    if (secretKey.length === this.secretKey.length && timingSafeEqual(secretKey, this.secretKey))
      this.cancelWait?.abort()
  }

  /** Sends a FATAL error, closes the socket and waits for the cleanup. */
  async terminate(sqlState: string, message: string) {
    const flushed = Promise.withResolvers<void>()
    if (!this.closed && this.socket.writable) {
      this.socket.end(errorResponse(message, { severity: 'FATAL', code: sqlState }), () => flushed.resolve())
      this.socket.once('close', () => flushed.resolve())
    }
    else {
      flushed.resolve()
    }
    await this.close()
    // A peer that stops reading never lets `end` finish.
    const timer = this.clock.setTimeout(() => flushed.resolve(), TERMINATE_GRACE_MS)
    await flushed.promise
    this.clock.clearTimeout(timer)
    this.socket.destroy()
  }

  /**
   * FATAL before startup completes, then a full close: a peer that keeps its side open must not hold a pending slot. Not
   * awaited: the cleanup waits for this queue.
   */
  private refuseStartup(sqlState: string, message: string) {
    void this.terminate(sqlState, message).catch((error: unknown) => {
      this.logger.error(`[#${this.id}] could not terminate connection:`, error)
      this.socket.destroy()
    })
  }

  private startupTimedOut() {
    this.startupTimer = null
    this.log('no startup packet in time, closing')
    this.socket.destroy()
  }

  private clearStartupTimer() {
    if (this.startupTimer) {
      this.clock.clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
  }

  private log(message: string, ...args: unknown[]) {
    this.logger.debug(`[#${this.id}] ${message}`, ...args)
  }

  private write(data: Uint8Array) {
    if (!this.closed && !this.socket.destroyed) {
      this.socket.write(data)
    }
  }

  private get inputFull() {
    return this.queuedChunks >= MAX_QUEUED_CHUNKS || this.queuedBytes >= this.socket.readableHighWaterMark
  }

  private onData(chunk: Buffer) {
    // Ended (a protocol violation, a refused startup): nothing more is read or buffered.
    if (this.closed || this.socket.writableEnded) {
      return
    }
    this.queuedChunks++
    this.queuedBytes += chunk.length
    this.clearPartialFrameTimer()
    this.clearIdleTimer()
    if (!this.inputPaused && this.inputFull) {
      this.inputPaused = true
      this.applyPause()
    }
    this.queue = this.queue.then(async () => {
      this.queuedChunks--
      this.queuedBytes -= chunk.length
      if (this.closed || this.socket.destroyed) {
        return
      }
      if (this.inputPaused && !this.inputFull) {
        this.inputPaused = false
        this.applyPause()
      }
      if (await this.readChunk(chunk)) {
        this.updateFrameBudget()
      }
      if (this.queuedChunks === 0)
        this.armIdleTimer()
    }).catch((error: unknown) => {
      const refused = startupRefusal(error)
      if (refused === null)
        this.logger.error(`[#${this.id}] could not handle client message:`, error)
      else
        this.log('startup setting refused, closing:', refused.text)
      const [code, text] = refused === null
        ? ['XX000', 'could not handle PostgreSQL message']
        : [refused.code, refused.text]
      void this.terminate(code, text).catch((cleanupError: unknown) => {
        this.logger.error(`[#${this.id}] could not terminate connection:`, cleanupError)
        this.socket.destroy()
      })
    })
  }

  /** Pauses the socket while the input queue is full or the frame budget is used up. */
  private applyPause() {
    const pause = this.inputPaused || this.budgetPaused
    if (pause === this.socketPaused || this.socket.destroyed) {
      return
    }
    this.socketPaused = pause
    if (pause)
      this.socket.pause()
    else
      this.socket.resume()
  }

  private updateFrameBudget() {
    if (this.closed) {
      return
    }
    const pending = this.frames.pendingBytes
    const mayRead = this.frameBudget.update(this, pending)
    if (this.frameBudget.isBlocking(this))
      this.armOverBudgetTimer()
    else
      this.clearOverBudgetTimer()
    if (mayRead) {
      this.armPartialFrameTimer(pending)
      return
    }
    if (this.budgetPaused) {
      return
    }
    this.budgetPaused = true
    this.applyPause()
    this.frameBudget.wait(this, () => {
      this.budgetPaused = false
      this.applyPause()
      this.armPartialFrameTimer(this.frames.pendingBytes)
    })
  }

  /** Only while reading: a connection paused by the budget is not to blame. Data restarts it (`onData`). */
  private armPartialFrameTimer(pending: number) {
    this.clearPartialFrameTimer()
    if (pending === 0 || this.closed || this.queuedChunks > 0) {
      return
    }
    this.partialFrameTimer = this.clock.setTimeout(() => {
      this.partialFrameTimer = null
      void this.terminate('08P01', `incomplete message: no data for ${PARTIAL_FRAME_TIMEOUT_MS / 1000} s`).catch((error: unknown) => {
        this.logger.error(`[#${this.id}] could not terminate connection:`, error)
        this.socket.destroy()
      })
    }, PARTIAL_FRAME_TIMEOUT_MS)
    this.partialFrameTimer.unref()
  }

  /** A slow trickle keeps the partial frame timer away, but must not hold back everyone else forever. */
  private armOverBudgetTimer() {
    if (this.overBudgetTimer !== null || this.closed) {
      return
    }
    this.overBudgetTimer = this.clock.setTimeout(() => {
      this.overBudgetTimer = null
      void this.terminate('08P01', `incomplete message held back other connections for ${OVER_BUDGET_TIMEOUT_MS / 1000} s`).catch((error: unknown) => {
        this.logger.error(`[#${this.id}] could not terminate connection:`, error)
        this.socket.destroy()
      })
    }, OVER_BUDGET_TIMEOUT_MS)
    this.overBudgetTimer.unref()
  }

  private clearOverBudgetTimer() {
    if (this.overBudgetTimer) {
      this.clock.clearTimeout(this.overBudgetTimer)
      this.overBudgetTimer = null
    }
  }

  private clearPartialFrameTimer() {
    if (this.partialFrameTimer) {
      this.clock.clearTimeout(this.partialFrameTimer)
      this.partialFrameTimer = null
    }
  }

  /** Returns false when the connection stops reading (ended, or a protocol violation). */
  private async readChunk(chunk: Buffer): Promise<boolean> {
    for (const frame of this.frames.read(chunk)) {
      if (this.socket.writableNeedDrain) {
        // The previous frame has already released the database if it reached ReadyForQuery idle.
        try {
          await once(this.socket, 'drain', { signal: this.lifetime.signal })
        }
        catch (error) {
          if (!this.closed && !this.socket.destroyed) {
            throw error
          }
        }
      }
      if (this.closed || this.socket.writableEnded || this.socket.destroyed) {
        return false
      }
      switch (frame.kind) {
        case 'sslRequest':
          this.write(sslNotSupported())
          break
        case 'cancelRequest':
          // Arrives on a connection of its own, which gets no answer. Only a wait for the database lock can be cancelled.
          this.registry.cancel(frame.processId, frame.secretKey)
          this.socket.end()
          return false
        case 'startup':
          await this.startup(frame)
          break
        case 'message':
          await this.handleMessage(frame.raw)
          break
        case 'invalid':
          // Like Postgres: a protocol violation ends the connection; the rest of the stream is not read.
          if (frame.reason === undefined) {
            this.socket.destroy()
          }
          else {
            // Not awaited: the cleanup waits for this queue. Also closes a peer that keeps its side half-open.
            void this.terminate('08P01', frame.reason).catch((error: unknown) => {
              this.logger.error(`[#${this.id}] could not terminate connection:`, error)
              this.socket.destroy()
            })
          }
          return false
      }
    }
    return true
  }

  private async startup({ protocolVersion, params, protocolOptions }: Extract<Frame, { kind: 'startup' }>) {
    this.clearStartupTimer()
    const major = protocolVersion >>> 16
    const minor = protocolVersion & 0xFFFF
    if (major !== PROTOCOL_MAJOR) {
      // Like Postgres: any other major (2.0 is gone, unknown request codes) ends the connection before anything else.
      this.refuseStartup(FEATURE_NOT_SUPPORTED, `unsupported frontend protocol ${major}.${minor}: server supports ${PROTOCOL_MAJOR}.0 to ${PROTOCOL_MAJOR}.${PROTOCOL_LATEST_MINOR}`)
      return
    }
    if (this.registry.startedCount >= this.maxConnections) {
      this.logger.warn(`Refused a connection: ${this.registry.startedCount} of ${this.maxConnections} connections are open`)
      this.refuseStartup(TOO_MANY_CLIENTS_SQLSTATE, TOO_MANY_CLIENTS_MESSAGE)
      return
    }
    const startupSettings = readStartupSettings(params)
    if ('code' in startupSettings) {
      this.refuseStartup(startupSettings.code, startupSettings.text)
      return
    }
    const database = params.database
    if (database && !this.shadow.isShadow(database) && database !== MAIN_DATABASE_NAME && !this.mainDatabaseAliases?.has(database)) {
      this.refuseStartup('3D000', `database "${database}" does not exist`)
      return
    }
    this.registry.markStarted(this)
    if (this.shadow.isShadow(database)) {
      this.database = 'shadow'
      this.log('connecting to fresh in-memory shadow database')
      try {
        this.db = await this.shadow.create(this.lifetime.signal)
      }
      catch (error) {
        if (this.closed) {
          return
        }
        if (error instanceof SidegresError && error.code === SHADOW_LIMIT_ERROR_CODE) {
          this.logger.warn(`Refused a shadow database connection: ${error.message}`)
          void this.terminate(TOO_MANY_CLIENTS_SQLSTATE, error.message).catch((terminateError: unknown) => {
            this.logger.error(`[#${this.id}] could not terminate connection:`, terminateError)
            this.socket.destroy()
          })
          return
        }
        throw error
      }
      this.ownsDb = true
    }
    else {
      this.db = this.mainDb
    }
    // Applied with this connection's first message, like its later `SET`s; the idle timeouts are timed here.
    this.db.presetSettings(this, startupSettings.settings)
    for (const [setting, ms] of startupSettings.idleTimeouts) {
      this.idleTimeouts[setting] = ms
      this.idleTimeoutDefaults[setting] = ms
    }
    const applicationName = startupSettings.settings.get('application_name') ?? ''
    this.applicationName = applicationName
    this.sharing.setApplicationName(applicationName)
    if (logsDebug(this.logger)) {
      this.log(connectLine(applicationName, this.database))
    }
    // Reported settings (TimeZone, DateStyle, …) as the startup packet set them.
    const statusParams = Object.fromEntries(Object.entries({ ...this.serverParams, application_name: applicationName })
      .map(([name, value]) => [name, startupSettings.settings.get(name.toLowerCase()) ?? value]))
    const encoding = startupSettings.clientEncoding
    this.write(Buffer.concat([
      // A newer 3.x minor or `_pq_.` options: the client learns which version and options apply, as from Postgres.
      ...(minor > PROTOCOL_LATEST_MINOR || protocolOptions.length > 0
        ? [
            negotiateProtocolVersion(PROTOCOL_LATEST_MINOR, protocolOptions),
          ]
        : []),
      authenticationOk(),
      // Pinned: PGlite exits converting output to most other encodings. The client learns UTF8 from ParameterStatus.
      ...(encoding === undefined || isSupportedClientEncoding(encoding)
        ? []
        : [
            noticeResponse(`client_encoding "${encoding}" is not supported, using UTF8`),
          ]),
      ...Object.entries(statusParams).map(([name, value]) => parameterStatus(name, value)),
      backendKeyData(this.id, this.secretKey),
      readyForQuery(TransactionStatus.Idle),
    ]))
  }

  private async handleMessage(raw: Buffer) {
    const db = this.db
    if (this.closed || !db) {
      return
    }
    const msg = parseFrontendMessage(raw)
    this.clearIdleTimer()
    if (msg.type === FrontendMessageType.Terminate) {
      this.socket.end()
      return
    }
    if (this.awaitingSync && msg.type !== FrontendMessageType.Sync) {
      // The failed message may have skipped the suspend while the rest of its batch was still queued.
      await this.suspendMetadataBatch(db)
      return
    }
    this.awaitingSync = false
    if (this.betweenBatches)
      this.metadataBatch = true
    this.betweenBatches = endsBatch(msg)
    const idleStatement = msg.type === FrontendMessageType.Query
      ? parseIdleTimeoutStatement(msg.sql)
      : null
    let idleRefusal: string | null = null
    if (idleStatement !== null) {
      if (!await this.checkStartup(db, msg))
        return
      idleRefusal = this.answerIdleTimeout(idleStatement)
      if (idleRefusal === null) {
        this.batchEnded(msg)
        return
      }
    }
    // Nothing of the batch is pending in PGlite: no need to wait for the lock just to answer the Sync or a Flush.
    const pendingNowhere = db.lock.owner !== this && !this.sharing.isBorrowing
    if (pendingNowhere && msg.type === FrontendMessageType.Flush)
      return
    if (this.syncAnsweredHere) {
      this.syncAnsweredHere = false
      if (pendingNowhere && msg.type === FrontendMessageType.Sync) {
        this.write(readyForQuery(this.transactionStatus))
        // Locks taken here earlier in the batch (an emulated `pg_advisory_xact_lock`) end with its implicit transaction.
        this.batchEnded(msg)
        return
      }
    }
    // Once per message: the guards read the whole statement.
    const refusal = idleRefusal === null && (msg.type === FrontendMessageType.Query || msg.type === FrontendMessageType.Parse)
      ? findRefusal(msg.sql)
      : null
    const advisory = idleRefusal === null && this.ownsDb === false && this.transactionStatus !== TransactionStatus.FailedTransaction
      ? await this.answerAdvisory(db, msg, refusal)
      : false
    if (advisory === true) {
      return
    }
    let sent = msg
    let refusedParse = false
    if (advisory !== false) {
      const simple = msg.type === FrontendMessageType.Query
      if (advisory.notices !== undefined && advisory.notices.length > 0)
        this.write(Buffer.concat(advisory.notices))
      if (this.mayRefuseHere(simple)) {
        this.refuseStatement(advisory.text, simple, advisory.code, advisory.hint)
        this.batchEnded(msg)
        return
      }
      // Like a failed statement: Postgres aborts the open transaction.
      sent = refusalQuery(advisory.text, advisory.code, advisory.hint)
      refusedParse = !simple
    }
    else if (idleRefusal !== null) {
      // An invalid value fails the open transaction, as in Postgres.
      sent = refusalQuery(idleRefusal, INVALID_PARAMETER_VALUE)
    }
    else if (msg.type === FrontendMessageType.Query || msg.type === FrontendMessageType.Parse) {
      if (!this.warnedSharedAdvisory && this.ownsDb === false && callsAdvisoryElsewhere(msg.sql) && parseAdvisoryCalls(msg.sql) === null) {
        this.warnedSharedAdvisory = true
        this.logger.warn(`[#${this.id}] ${SHARED_ADVISORY_WARNING}`)
      }
      if (refusal !== null && this.mayRefuseHere(msg.type === FrontendMessageType.Query)) {
        this.refuseStatement(refusal, msg.type === FrontendMessageType.Query)
        return
      }
      if (refusal !== null) {
        // Like a failed statement: Postgres aborts the implicit transaction or fails the open one.
        sent = refusalQuery(refusal)
        refusedParse = msg.type === FrontendMessageType.Parse
      }
    }
    const sql = this.trackStatement(sent, db.lock.borrowingEnabled)
    const querySql = this.queries.observe(msg)

    if (!await this.enterDatabase(db, sent, sql)) {
      return
    }
    this.usedDatabase = true
    if (!isMetadataMessage(msg))
      this.metadataBatch = false
    const snapshot = this.sharing.isBorrowing
      ? 'unchanged'
      : this.snapshotEffect(sent)
    const startedAt = this.clock.now()
    const { status, failed } = await this.execute(db, sent, sql, refusedParse)
    // `COMMIT; BEGIN` in one query (or two Executes) leaves the transaction open: status T keeps the flag otherwise.
    if (snapshot !== 'unchanged' && !failed)
      this.snapshotTaken = snapshot === 'taken'
    this.batchInDatabase = !endsBatch(msg)
    if (this.sharing.inMetadataLoan) {
      // Always rolled back: undoes the locks a Parse took; prepared statements are not transactional.
      await this.endBorrow(db, true)
      this.batchInDatabase = false
      this.syncAnsweredHere = true
    }
    if (querySql !== undefined && logsDebug(this.logger)) {
      this.log(queryLine(querySql, this.clock.now() - startedAt))
    }
    if (status) {
      this.transactionStatus = status
    }
    this.leaveDatabase(db, status, failed)
    // After an engine error PGlite's state is unknown: the client's Sync goes there.
    if (failed)
      this.metadataBatch = false
    else if (status === null && (msg.type === FrontendMessageType.Flush || this.awaitingSync))
      await this.suspendMetadataBatch(db)
    this.batchEnded(msg)
  }

  /**
   * Before a statement answered here, while the database is free: a startup setting PGlite refuses ends the connection
   * (thrown), as it would at the first statement sent there. Never waits for another connection, which may wait for an
   * advisory lock of this one. `false`: the client was told the wait ended.
   */
  private async checkStartup(db: Database, msg: FrontendMessage) {
    if (!db.startupPending(this) || (db.lock.owner !== null && db.lock.owner !== this))
      return true
    if (!await this.enterDatabase(db, msg, undefined, false))
      return false
    try {
      await db.applyStartup()
    }
    finally {
      if (this.transactionStatus === TransactionStatus.Idle && !this.closed)
        db.lock.release(this)
    }
    return true
  }

  /**
   * A client waiting on a metadata-only batch without Sync (postgres.js fetches unknown types on another connection)
   * would hold the lock forever. Nothing ran: end the implicit transaction in PGlite, release, answer the Sync here.
   * Prepared statements survive; a later Bind takes the lock again.
   */
  private async suspendMetadataBatch(db: Database) {
    if (!this.metadataBatch || this.ownsDb || this.transactionStatus !== TransactionStatus.Idle || this.sharing.isBorrowing || db.lock.owner !== this)
      return
    // More of the batch is already here: it runs right away, no need to release and take the lock again.
    if (this.queuedChunks > 0 || this.frames.pendingBytes > 0)
      return
    const internalSync = parseFrontendMessage(sync())
    let status: TransactionStatusCode | null
    try {
      status = readFinalStatus(await db.exec(internalSync.raw))
    }
    catch (error) {
      // PGlite's state is unknown: keep the lock, the client's Sync goes there.
      this.metadataBatch = false
      if (this.answerEngineError(internalSync, error))
        this.awaitingSync = true
      return
    }
    this.batchInDatabase = false
    this.syncAnsweredHere = true
    if (status === TransactionStatus.Idle)
      this.leaveDatabase(db, status, false)
  }

  /**
   * `SET`, `SHOW` and `RESET` of an idle timeout, answered here. Unlike Postgres, a ROLLBACK keeps a value set. Returns
   * the error of an invalid value inside a transaction instead, to fail it in PGlite.
   */
  private answerIdleTimeout(statement: IdleTimeoutStatement): string | null {
    const answer = (body: Buffer) => this.write(Buffer.concat([
      body,
      readyForQuery(this.transactionStatus),
    ]))
    if (this.transactionStatus === TransactionStatus.FailedTransaction) {
      answer(errorResponse('current transaction is aborted, commands ignored until end of transaction block', { code: IN_FAILED_SQL_TRANSACTION }))
      return null
    }
    if (statement.kind === 'show') {
      answer(showResponse(statement.setting, this.idleTimeouts[statement.setting]))
      return null
    }
    const value = statement.kind === 'set' && statement.value !== null
      ? readIdleTimeout(statement.setting, statement.value)
      : { ms: this.idleTimeoutDefaults[statement.setting] }
    if ('error' in value) {
      if (this.transactionStatus !== TransactionStatus.Idle || this.sharing.isBorrowing)
        return value.error
      answer(errorResponse(value.error, { code: INVALID_PARAMETER_VALUE }))
      return null
    }
    this.idleTimeouts[statement.setting] = value.ms
    answer(commandComplete(statement.kind === 'set'
      ? 'SET'
      : 'RESET'))
    return null
  }

  /** Like Postgres: armed when the client got its ReadyForQuery and sends nothing more. */
  private armIdleTimer() {
    this.clearIdleTimer()
    // A partial message has its own timer.
    if (this.closed || this.db === null || !this.betweenBatches || this.awaitingSync || this.queuedChunks > 0 || this.frames.pendingBytes > 0)
      return
    const inTransaction = this.transactionStatus !== TransactionStatus.Idle
    const ms = inTransaction
      ? this.idleTimeouts.idle_in_transaction_session_timeout
      : this.idleTimeouts.idle_session_timeout
    if (ms === 0)
      return
    this.idleTimer = this.clock.setTimeout(() => {
      this.idleTimer = null
      if (this.queuedChunks === 0)
        this.idleTimedOut(inTransaction)
    }, ms)
    this.idleTimer.unref()
  }

  private idleTimedOut(inTransaction: boolean) {
    if (inTransaction)
      this.logger.warn(`[#${this.id}] idle-in-transaction timeout, rolling back and closing connection: ${this.loggedSql}`)
    else
      this.log('idle-session timeout, closing')
    const [code, text] = inTransaction
      ? [IDLE_IN_TRANSACTION_TIMEOUT, 'terminating connection due to idle-in-transaction timeout']
      : [IDLE_SESSION_TIMEOUT, 'terminating connection due to idle-session timeout']
    void this.terminate(code, text).catch((error: unknown) => {
      this.logger.error(`[#${this.id}] could not terminate connection:`, error)
      this.socket.destroy()
    })
  }

  private clearIdleTimer() {
    if (this.idleTimer) {
      this.clock.clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  /** DEALLOCATE ALL drops the prepared statements, DISCARD ALL also the portals: also those answered here. */
  private forgetAdvisoryStatements(portals: boolean) {
    this.advisoryStatements.clear()
    this.savepointStatements.clear()
    if (portals) {
      this.advisoryPortals.clear()
      this.savepointPortals.clear()
    }
  }

  /** Transaction-level advisory locks end with the transaction, unnamed advisory portals with the batch. */
  private batchEnded(msg: FrontendMessage) {
    if (!endsBatch(msg)) {
      return
    }
    this.advisoryBatch = false
    // Like Postgres: portals end with their transaction, an implicit one at Sync.
    if (this.transactionStatus === TransactionStatus.Idle) {
      this.advisoryPortals.clear()
      this.savepointPortals.clear()
      this.advisoryLocks.releaseAll(this, 'xact')
      this.savepoints.clear()
    }
  }

  /**
   * Answers plain `SELECT pg_advisory_*(…)` statements, simple or extended, with locks held per connection: in PGlite's
   * one session every connection would share them. Everything else goes to PGlite. A failure is returned, to be raised
   * like a refused statement.
   */
  private async answerAdvisory(db: Database, msg: FrontendMessage, refusal: string | null): Promise<boolean | AdvisoryFailure> {
    switch (msg.type) {
      case FrontendMessageType.Query: {
        const parsed = parseAdvisoryCalls(msg.sql)
        // The guards first, whatever the key allowlist lets through.
        const expressions = parsed === null && refusal === null
          ? parseAdvisoryExpressionCall(msg.sql)
          : null
        const evaluated = expressions === null
          ? null
          : await this.evaluateAdvisoryKeys(db, msg, expressions)
        if (evaluated === 'answered')
          return true
        const calls = evaluated === null
          ? parsed
          : [
              evaluated,
            ]
        if (calls === null || calls.some(call => call.args.some(argument => 'parameter' in argument))) {
          return false
        }
        const keys = calls.map(call => call.args.map(argument => 'value' in argument
          ? argument.value
          : null))
        // A key out of range: the engine reports it.
        if (calls.some((call, index) => !validKeys(call, keys[index] ?? []))) {
          return false
        }
        if (!await this.checkStartup(db, msg))
          return true
        const querySql = this.queries.observe(msg)
        const startedAt = this.clock.now()
        const answer = await this.runAdvisory(db, calls, keys, [], true)
        if (!Buffer.isBuffer(answer)) {
          return answer
        }
        this.write(Buffer.concat([
          answer,
          readyForQuery(this.transactionStatus),
        ]))
        if (querySql !== undefined && logsDebug(this.logger)) {
          this.log(queryLine(querySql, this.clock.now() - startedAt))
        }
        this.batchEnded(msg)
        return true
      }
      case FrontendMessageType.Parse: {
        const calls = parseAdvisoryCalls(msg.sql)
        if (calls === null) {
          this.advisoryStatements.delete(msg.statement)
          return false
        }
        this.advisoryStatements.set(msg.statement, {
          calls,
          sql: shortSql(msg.sql),
        })
        this.advisoryBatch = true
        this.write(message(BackendMessageType.ParseComplete))
        return true
      }
      case FrontendMessageType.Bind: {
        const statement = this.advisoryStatements.get(msg.statement)
        if (statement === undefined) {
          this.advisoryPortals.delete(msg.portal)
          return false
        }
        const calls = statement.calls
        this.advisoryBatch = true
        const bind = readBind(msg.rest)
        const values: Array<Array<bigint | null>> = []
        for (const call of calls) {
          const callValues: Array<bigint | null> = []
          for (const argument of call.args) {
            const value = 'value' in argument
              ? argument.value
              : (() => {
                  const raw = bind?.values[argument.parameter - 1]
                  if (raw === null)
                    return null
                  return raw === undefined
                    ? undefined
                    : readInteger(raw, bind?.formats[argument.parameter - 1] ?? 0) ?? undefined
                })()
            if (value === undefined) {
              return { text: 'invalid input syntax for type bigint', code: INVALID_TEXT_REPRESENTATION }
            }
            callValues.push(value)
          }
          if (!validKeys(call, callValues)) {
            return { text: 'advisory lock key out of range', code: NUMERIC_VALUE_OUT_OF_RANGE }
          }
          values.push(callValues)
        }
        const binary = resultFormats(bind?.resultFormats ?? [], calls.length)
        if ('text' in binary)
          return binary
        this.advisoryPortals.set(msg.portal, {
          calls,
          values,
          binary,
          sql: statement.sql,
        })
        this.write(message(BackendMessageType.BindComplete))
        return true
      }
      case FrontendMessageType.Describe: {
        const statement = msg.target === TARGET_STATEMENT
          ? this.advisoryStatements.get(msg.name)?.calls
          : undefined
        const portal = msg.target === TARGET_STATEMENT
          ? undefined
          : this.advisoryPortals.get(msg.name)
        if (statement !== undefined) {
          this.write(Buffer.concat([
            parameterDescription(statement),
            rowDescription(statement, []),
          ]))
        }
        else if (portal !== undefined) {
          this.write(rowDescription(portal.calls, portal.binary))
        }
        else {
          return false
        }
        this.advisoryBatch = true
        return true
      }
      case FrontendMessageType.Execute: {
        const portal = this.advisoryPortals.get(msg.portal)
        if (portal === undefined) {
          return false
        }
        this.advisoryBatch = true
        if (!await this.checkStartup(db, msg))
          return true
        const startedAt = this.clock.now()
        const answer = await this.runAdvisory(db, portal.calls, portal.values, portal.binary, false)
        if (!Buffer.isBuffer(answer)) {
          return answer
        }
        this.write(answer)
        if (logsDebug(this.logger))
          this.log(queryLine(portal.sql, this.clock.now() - startedAt))
        return true
      }
      case FrontendMessageType.Close: {
        const known = msg.target === TARGET_STATEMENT
          ? this.advisoryStatements.delete(msg.name)
          : this.advisoryPortals.delete(msg.name)
        if (!known) {
          return false
        }
        this.advisoryBatch = true
        this.write(message(BackendMessageType.CloseComplete))
        return true
      }
      case FrontendMessageType.Sync: {
        // Nothing of the batch reached PGlite: no need to wait for the database lock to answer it.
        if (!this.advisoryBatch || this.batchInDatabase || db.lock.owner === this || this.sharing.isBorrowing) {
          return false
        }
        this.write(readyForQuery(this.transactionStatus))
        this.batchEnded(msg)
        return true
      }
      default:
        return false
    }
  }

  /**
   * The wait can never end: this connection owns the database lock, which a holder of the advisory lock waits for. In
   * Postgres both would run; here the holder cannot.
   */
  private advisoryDeadlock(db: Database, key: string, mode: 'exclusive' | 'shared') {
    return db.lock.owner === this
      && this.advisoryLocks.blockers(key, this, mode).some(blocker => blocker instanceof ClientConnection && db.lock.isWaiting(blocker))
  }

  /**
   * Runs the advisory calls of one select left to right: the answer without ReadyForQuery, or why one failed. Like
   * Postgres, session locks taken by earlier calls stay; transaction-level ones end with the failed transaction.
   * `describe`: a simple Query, whose answer starts with the RowDescription.
   */
  private async runAdvisory(db: Database, calls: AdvisoryCall[], values: Array<Array<bigint | null>>, binary: ResultFormats, describe: boolean): Promise<Buffer | AdvisoryFailure> {
    const notices: Buffer[] = []
    const results: Array<boolean | null> = []
    for (const [index, call] of calls.entries()) {
      const outcome = await this.runAdvisoryCall(db, call, values[index] ?? [])
      if ('text' in outcome)
        return { ...outcome, notices }
      if (outcome.notice !== null)
        notices.push(outcome.notice)
      results.push(outcome.result)
    }
    return Buffer.concat([
      ...(describe
        ? [
            rowDescription(calls, binary),
          ]
        : []),
      ...notices,
      resultRows(calls, results, binary),
    ])
  }

  /** Runs one advisory call: its result (`null` for a NULL key) and a notice, or why it failed. */
  private async runAdvisoryCall(db: Database, call: AdvisoryCall, values: Array<bigint | null>): Promise<{ result: boolean | null, notice: Buffer | null } | AdvisoryFailure> {
    const { operation, mode, level } = call.fn
    const keys = values.filter(value => value !== null)
    // Strict functions: a NULL key gives NULL and takes no lock.
    if (keys.length !== values.length) {
      return { result: null, notice: null }
    }
    const key = advisoryKey(keys) ?? ''
    if ((operation === 'lock' || operation === 'try') && !this.advisoryLocks.hasRoom(key, this))
      return this.lockTableFull()
    let result = true
    let notice: Buffer | null = null
    // Taken at once when free; a wait otherwise.
    if (operation === 'lock' && !this.advisoryLocks.tryAcquire(key, this, mode, level)) {
      if (this.advisoryDeadlock(db, key, mode) || this.advisoryLocks.wouldDeadlock(key, this, mode)) {
        return this.deadlockDetected()
      }
      const cancel = new AbortController()
      const deadlock = new AbortController()
      this.cancelWait = cancel
      let timer: TimerHandle | null = null
      const check = () => {
        if (this.advisoryDeadlock(db, key, mode))
          deadlock.abort()
        else
          timer = this.clock.setTimeout(check, DEADLOCK_CHECK_MS)
      }
      timer = this.clock.setTimeout(check, DEADLOCK_CHECK_MS)
      try {
        await this.advisoryLocks.acquire(key, this, mode, level, AbortSignal.any([this.lifetime.signal, cancel.signal, deadlock.signal]))
      }
      catch (error) {
        if (!(error instanceof SidegresError && error.code === 'ABORTED')) {
          throw error
        }
        if (deadlock.signal.aborted && !cancel.signal.aborted && !this.closed) {
          return this.deadlockDetected()
        }
        return { text: 'canceling statement due to user request', code: QUERY_CANCELED }
      }
      finally {
        this.cancelWait = null
        if (timer !== null)
          this.clock.clearTimeout(timer)
      }
    }
    else if (operation === 'try') {
      result = this.advisoryLocks.tryAcquire(key, this, mode, level)
    }
    else if (operation === 'unlock') {
      result = this.advisoryLocks.release(key, this, mode)
      notice = result
        ? null
        : notHeldWarning(mode)
    }
    else if (operation === 'unlock_all') {
      this.advisoryLocks.releaseAll(this, 'session')
    }
    if (level === 'xact' && result && (operation === 'lock' || operation === 'try'))
      this.savepoints.took({ key, mode })
    return { result, notice }
  }

  /**
   * Evaluates the key expressions of a plain advisory call through the engine, in this connection's session and open
   * transaction (under a savepoint, so a failure leaves it intact): the call with constant keys, `answered` when the
   * wait for the database was cancelled, or null to pass the statement through as it is.
   */
  private async evaluateAdvisoryKeys(db: Database, msg: FrontendMessage, call: AdvisoryExpressionCall): Promise<AdvisoryCall | 'answered' | null> {
    if (this.sharing.isBorrowing)
      return null
    if (!await this.enterDatabase(db, msg, undefined, false))
      return 'answered'
    this.usedDatabase = true
    const inTransaction = this.transactionStatus === TransactionStatus.InTransaction
    const select = advisoryKeysQuery(call)
    let response: Buffer
    let failed: boolean
    try {
      // Alone first: a key that does not parse would otherwise reject it too and abort the transaction.
      if (inTransaction && hasErrorResponse(await db.exec(simpleQuery(`SAVEPOINT ${KEY_SAVEPOINT}`)))) {
        this.leaveDatabase(db, this.transactionStatus, false)
        return null
      }
      response = await db.exec(simpleQuery(inTransaction
        ? `${select}; RELEASE SAVEPOINT ${KEY_SAVEPOINT}`
        : select))
      failed = hasErrorResponse(response)
      if (failed && inTransaction)
        response = await db.exec(simpleQuery(`ROLLBACK TO SAVEPOINT ${KEY_SAVEPOINT}; RELEASE SAVEPOINT ${KEY_SAVEPOINT}`))
    }
    catch (error) {
      // Ends the connection (`onData`).
      if (startupRefusal(error) !== null)
        throw error
      // The statement itself meets the engine error, answered as usual.
      this.leaveDatabase(db, this.transactionStatus, false)
      return null
    }
    const status = readFinalStatus(response)
    if (status !== null)
      this.transactionStatus = status
    this.leaveDatabase(db, status, false)
    const rows = failed
      ? null
      : dataRows(response)
    // A pure key gives one row.
    const row = rows?.length === 1
      ? rows[0]
      : undefined
    if (row === undefined || row.length !== call.args.length)
      return null
    return {
      fn: call.fn,
      args: row.map(value => ({
        value: value === null
          ? null
          : BigInt(value.toString('utf8')),
      })),
      column: call.column,
    }
  }

  /** Follows SAVEPOINT, ROLLBACK TO and RELEASE that completed, for the transaction-level advisory locks. */
  private trackSavepoints(msg: FrontendMessage, response: Buffer) {
    let ops: Array<SavepointOp | null> = []
    if (msg.type === FrontendMessageType.Query && SAVEPOINT_WORDS.test(msg.sql)) {
      const completed = completedStatements(response)
      const plan = savepointPlan(msg.sql, completed) ?? { ops: [], count: 0 }
      // Statements split otherwise than Postgres did: which ones completed is unknown, locks stay to the transaction's end.
      const aligned = hasErrorResponse(response)
        ? completed < plan.count
        : completed === plan.count
      if (aligned)
        ops = plan.ops
      else
        this.savepoints.forget()
    }
    else if (msg.type === FrontendMessageType.Parse) {
      const parsed = SAVEPOINT_WORDS.test(msg.sql)
        ? savepointPlan(msg.sql, 1) ?? { ops: [], count: 0 }
        : { ops: [], count: 0 }
      const [op = null] = parsed.ops
      if (op !== null && parsed.count === 1)
        this.savepointStatements.set(msg.statement, op)
      else
        this.savepointStatements.delete(msg.statement)
    }
    else if (msg.type === FrontendMessageType.Bind) {
      const op = this.savepointStatements.get(msg.statement)
      if (op === undefined)
        this.savepointPortals.delete(msg.portal)
      else
        this.savepointPortals.set(msg.portal, op)
    }
    else if (msg.type === FrontendMessageType.Execute && completedStatements(response) > 0) {
      const op = this.savepointPortals.get(msg.portal)
      // A savepoint command this connection did not see bound: which savepoint it hit is unknown.
      if (op === undefined && hasSavepointTag(response))
        this.savepoints.forget()
      ops = [
        op ?? null,
      ]
    }
    for (const op of ops) {
      for (const { key, mode } of op === null
        ? []
        : this.savepoints.apply(op)) {
        this.advisoryLocks.releaseXact(key, this, mode)
      }
    }
  }

  private lockTableFull(): AdvisoryFailure {
    this.logger.warn(`[#${this.id}] advisory lock table full: ${this.advisoryLocks.maxEntries} locks held`)
    return {
      text: 'out of shared memory',
      code: OUT_OF_MEMORY,
      hint: `The server holds at most ${this.advisoryLocks.maxEntries} advisory locks at once; release locks that are no longer needed.`,
    }
  }

  private deadlockDetected(): AdvisoryFailure {
    this.logger.warn(`[#${this.id}] advisory lock deadlock: this connection holds the database lock that the lock's holder waits for`)
    return { text: 'deadlock detected', code: DEADLOCK_DETECTED }
  }

  /** Nothing to fail: no open transaction, and nothing of the current batch ran yet. */
  private mayRefuseHere(simple: boolean) {
    return this.transactionStatus === TransactionStatus.Idle && !this.sharing.isBorrowing && (simple || !this.batchInDatabase)
  }

  /**
   * PGlite exits on `COPY … FROM STDIN` over the wire, on `COPY … PROGRAM` and on output in most client encodings. Never
   * sent on: a Query gets its ReadyForQuery here, a Parse skips the rest of its batch like any failed extended message.
   */
  private refuseStatement(text: string, simple: boolean, code = FEATURE_NOT_SUPPORTED, hint?: string) {
    const error = errorResponse(text, hint === undefined
      ? { code }
      : { code, hint })
    if (simple) {
      this.write(Buffer.concat([
        error,
        readyForQuery(this.transactionStatus),
      ]))
    }
    else {
      this.write(error)
      this.awaitingSync = true
    }
  }

  private trackStatement(msg: FrontendMessage, borrowingEnabled: boolean) {
    if (borrowingEnabled && msg.type === FrontendMessageType.Execute) {
      this.sharing.noteExecute(msg.portal)
    }
    if (msg.type !== FrontendMessageType.Query && msg.type !== FrontendMessageType.Parse) {
      return
    }
    this.lastSql = msg.sql.replace(/\s+/g, ' ').slice(0, MAX_LOGGED_SQL_LENGTH)
    this.loggedSql = shortSql(msg.sql)
    if (borrowingEnabled || (msg.type === FrontendMessageType.Query && /\bdeallocate\b/i.test(msg.sql))) {
      const sql = classifyBorrowSql(msg.sql)
      if (borrowingEnabled) {
        this.sharing.noteStatement(msg.sql, sql)
      }
      return sql
    }
  }

  /**
   * Makes sure this connection may talk to PGlite: as owner of the lock, or inside the owner's transaction (`borrowing`).
   * Returns `false` if the message must not run.
   */
  /** `borrow`: false takes the lock itself, never another connection's transaction. */
  private async enterDatabase(db: Database, msg: FrontendMessage, sql: BorrowSql | undefined, borrow = true) {
    const mayBorrow = borrow && db.lock.borrowingEnabled && this.sharing.mayBorrow(msg, sql)
    const metadataOnly = borrow && this.mayTakeMetadataLoan(db, msg)
    if (this.sharing.isBorrowing) {
      if (mayBorrow) {
        return true
      }
      // Would end or change the transaction of the other connection.
      this.logger.error(`[#${this.id}] statement not allowed inside a borrowed transaction, closing connection: ${this.loggedSql}`)
      await this.endBorrow(db, true)
      this.socket.destroy()
      return false
    }

    const loanKind: LoanKind = msg.type === FrontendMessageType.Query && sql?.control === 'begin'
      ? 'transaction'
      : 'statement'
    const cancel = new AbortController()
    this.cancelWait = cancel
    // Only the wait for the lock can time out: a statement running inside PGlite blocks every timer.
    const timeout = db.waitTimeout(this)
    const timedOut = new AbortController()
    const timer = timeout === null
      ? null
      : this.clock.setTimeout(() => timedOut.abort(), timeout.ms)
    try {
      await this.waitForDatabase(db, { mayBorrow, metadataOnly, loanKind }, AbortSignal.any([this.lifetime.signal, cancel.signal, timedOut.signal]))
    }
    catch (error) {
      const aborted = error instanceof SidegresError && error.code === 'ABORTED'
      if (aborted && !this.closed && (cancel.signal.aborted || timedOut.signal.aborted)) {
        this.answerCancelled(msg, cancel.signal.aborted || timeout === null
          ? { text: 'canceling statement due to user request', code: QUERY_CANCELED }
          : timeout.setting === 'lock_timeout'
            ? { text: 'canceling statement due to lock timeout', code: LOCK_NOT_AVAILABLE }
            : { text: 'canceling statement due to statement timeout', code: QUERY_CANCELED })
        return false
      }
      if (!(this.closed && aborted)) {
        throw error
      }
    }
    finally {
      this.cancelWait = null
      if (timer !== null)
        this.clock.clearTimeout(timer)
    }
    if (!this.closed) {
      return true
    }
    // Disconnected while waiting. An owner keeps the lock: `cleanup` rolls back its open transaction, then releases it.
    if (this.sharing.isBorrowing) {
      await this.endBorrow(db, true)
    }
    return false
  }

  /** Cancel or timeout while waiting. Like Postgres: nothing ran, the transaction state stays. An extended batch skips to its Sync. */
  private answerCancelled(msg: FrontendMessage, reason: { text: string, code: string }) {
    const error = errorResponse(reason.text, { code: reason.code })
    if (msg.type === FrontendMessageType.Query || msg.type === FrontendMessageType.FunctionCall) {
      this.write(Buffer.concat([
        error,
        readyForQuery(this.transactionStatus),
      ]))
      return
    }
    this.write(error)
    if (msg.type === FrontendMessageType.Sync) {
      this.write(readyForQuery(this.transactionStatus))
      return
    }
    this.awaitingSync = true
    this.syncAnsweredHere = true
  }

  /** Afterwards this connection either owns the database or runs inside the owner's transaction (`borrowing`). */
  private async waitForDatabase(db: Database, { mayBorrow, metadataOnly, loanKind }: { mayBorrow: boolean, metadataOnly: boolean, loanKind: LoanKind }, signal: AbortSignal) {
    const blocker = db.lock.owner
    const blockerSql = blocker?.loggedSql ?? blocker?.lastSql
    const waitStart = this.clock.now()
    let mode = await db.lock.acquire(this, { mayBorrow, metadataOnly, signal })
    if (mode === 'metadata') {
      if (this.closed) {
        db.lock.endBorrow(this)
        return
      }
      if (await this.sharing.begin(db, 'metadata')) {
        let same: boolean
        try {
          same = await db.parsesLikeOwner(this)
        }
        catch (error) {
          await this.endBorrow(db, true)
          throw error
        }
        if (same)
          return
        // The statement could mean something else in the owner's session, or see its uncommitted DDL: wait like any other message.
        await this.endBorrow(db, true)
      }
      mode = await db.lock.acquire(this, { mayBorrow, signal })
    }
    if (mode === 'borrowed') {
      if (this.closed) {
        db.lock.endBorrow(this)
        return
      }
      if (await this.sharing.begin(db, loanKind)) {
        return
      }
      await db.lock.acquire(this, { signal })
    }
    const waited = this.clock.now() - waitStart
    if (waited > SLOW_LOCK_WAIT_MS && blocker && blocker !== this) {
      this.logger.warn(`[#${this.id}] waited ${(waited / 1000).toFixed(1)}s for the open transaction of [#${blocker.id}].\n`
        + `  waiting: ${this.loggedSql}\n  transaction was at: ${blockerSql}`)
    }
  }

  /**
   * A message that runs nothing may run inside another connection's idle open transaction (`metadata` loan) when nothing
   * of this connection is pending in PGlite: a client on one thread may wait for its Parse before it serves the owner.
   */
  private mayTakeMetadataLoan(db: Database, msg: FrontendMessage) {
    return isMetadataMessage(msg) && msg.type !== FrontendMessageType.Flush && !this.ownsDb && this.transactionStatus === TransactionStatus.Idle
      && !this.batchInDatabase && db.lock.owner !== this
  }

  /** Runs the message and answers the client. */
  /** `refusedParse`: `msg` raises the refusal of a Parse; its answer goes without ReadyForQuery, and the batch skips to Sync. */
  private async execute(db: Database, msg: FrontendMessage, sql: BorrowSql | undefined, refusedParse = false): Promise<ExecutionResult> {
    try {
      if (this.sharing.inTransactionLoan && msg.type === FrontendMessageType.Query && sql?.control) {
        await this.statements.clearUnnamed(db)
        this.sharing.forgetUnnamed()
        return this.answerLoanControl(db, sql.control)
      }
      if (msg.type === FrontendMessageType.Query && sql?.deallocateAll && this.transactionStatus === TransactionStatus.FailedTransaction) {
        // Like Postgres: nothing runs, everything stays tracked.
        const refused = Buffer.concat([
          errorResponse('current transaction is aborted, commands ignored until end of transaction block', { code: IN_FAILED_SQL_TRANSACTION }),
          readyForQuery(this.transactionStatus),
        ])
        this.queries.completed(msg, refused)
        this.write(refused)
        return { status: this.transactionStatus, failed: true }
      }
      if (msg.type === FrontendMessageType.Query && sql?.deallocateAll) {
        // PGlite would deallocate the statements of all connections.
        await this.statements.clearUnnamed(db)
        await this.statements.deallocateAll(db)
        await db.deallocatePrepared(this)
        this.sharing.forgetUnnamed()
        this.sharing.deallocateAll()
        this.forgetAdvisoryStatements(false)
        const done = Buffer.concat([
          commandComplete('DEALLOCATE ALL'),
          readyForQuery(this.transactionStatus),
        ])
        this.queries.completed(msg, done)
        this.write(done)
        return { status: this.transactionStatus, failed: false }
      }

      const raw = await this.statements.exec(db, msg)
      if (!this.sharing.isBorrowing)
        this.trackUnnamedPortal(msg, raw)
      if (refusedParse) {
        this.listenBatchFailed = true
        this.write(withoutReadyForQuery(raw))
        this.awaitingSync = true
        return { status: null, failed: false }
      }
      const response = this.trackListens(msg, raw)
      this.trackIdleTimeouts(msg, response)
      this.queries.completed(msg, response)
      // DISCARD ALL includes pg_advisory_unlock_all(); it cannot run inside a transaction, so it comes alone.
      if (msg.type === FrontendMessageType.Query && defaultsReset(msg.sql) === 'all' && !hasErrorResponse(response)) {
        this.advisoryLocks.releaseAll(this, 'session')
        this.forgetAdvisoryStatements(true)
      }
      this.trackSavepoints(msg, response)
      if (db.lock.borrowingEnabled) {
        this.sharing.observeMessage(msg, response, sql)
      }
      // PGlite skips to the next Sync itself, but not after an error raised for a lost answer.
      if (!endsBatch(msg) && hasErrorResponse(response)) {
        this.awaitingSync = true
      }
      let status = readFinalStatus(response)
      if (this.sharing.isBorrowing && !this.sharing.inTransactionLoan && status) {
        await this.endBorrow(db, status === TransactionStatus.FailedTransaction)
        // The client is not inside a transaction of its own.
        status = TransactionStatus.Idle
        overwriteFinalStatus(response, status)
      }
      if (this.relistenPending && status === TransactionStatus.Idle && !this.sharing.isBorrowing) {
        await this.relisten(db)
      }
      this.write(response)
      return { status, failed: false }
    }
    catch (error) {
      if (error instanceof ResultTooLargeError && !this.sharing.inTransactionLoan) {
        return this.answerTooLarge(db, msg, error)
      }
      this.listenBatchFailed = true
      if (!this.answerEngineError(msg, error)) {
        return { status: null, failed: true }
      }
      if (this.sharing.inTransactionLoan) {
        // PGlite's state is unknown: give the owner its transaction back and drop the borrower.
        await this.endBorrow(db, true)
        this.socket.destroy()
        return { status: null, failed: true }
      }
      if (!endsBatch(msg)) {
        this.awaitingSync = true
        return { status: null, failed: true }
      }
      if (this.sharing.isBorrowing) {
        await this.endBorrow(db, true)
      }
      this.settleListens(this.transactionStatus)
      this.write(readyForQuery(this.transactionStatus))
      return { status: this.transactionStatus, failed: true }
    }
  }

  private get listenChannels() {
    return this.ownsDb
      ? this.ownListenChannels
      : this.mainListenChannels
  }

  /**
   * Notes this connection's `LISTEN`/`UNLISTEN` (applied when its transaction commits), then keeps only notifications of
   * channels it listens to: PGlite puts every notification of its one session into the notifier's answer. A channel no
   * connection is known to listen to (`LISTEN` inside a function) stays with the notifier.
   */
  private trackListens(msg: FrontendMessage, response: Buffer) {
    const channels = this.listenChannels
    this.listenBatchFailed ||= hasErrorResponse(response)
    const sql = msg.type === FrontendMessageType.Query
      ? msg.sql
      : msg.type === FrontendMessageType.Execute
        ? this.statements.portalSql(msg.portal)
        : undefined
    if (sql !== undefined && (this.pendingListenOps.length > 0 || MAY_LISTEN.test(sql))) {
      // Each completed statement has its CommandComplete, in order; the rest did not run.
      const statements = listenStatements(sql)
      for (const [index, tag] of commandTags(response).entries()) {
        const statement = statements[index]
        this.pendingListenOps.push(...(statement?.ops ?? []))
        if (tag === 'COMMIT') {
          this.commitListens()
        }
        else if (tag === 'ROLLBACK' && statement?.rollbackToSavepoint !== true) {
          this.pendingListenOps = []
        }
      }
    }
    const status = readFinalStatus(response)
    if (status !== null) {
      this.settleListens(status)
    }
    return filterNotifications(response, channel => channels.listens(this, channel) || !channels.known(channel), this.id)
  }

  /**
   * Takes over the idle timeout changes of the statements PGlite completed (one CommandComplete each, in order): at a
   * `COMMIT` in the query and at the end of a query without error. A `ROLLBACK` in the query (not `ROLLBACK TO`) or an
   * error drops the changes not yet taken over; a `ROLLBACK` in a later query does not undo them.
   */
  private trackIdleTimeouts(msg: FrontendMessage, response: Buffer) {
    if (msg.type !== FrontendMessageType.Query)
      return
    const statements = idleTimeoutChanges(msg.sql)
    if (statements.length === 0)
      return
    let pending: IdleTimeoutChange[] = []
    const apply = () => {
      for (const [setting, to] of pending) {
        this.idleTimeouts[setting] = to === 'off'
          ? 0
          : this.idleTimeoutDefaults[setting]
      }
      pending = []
    }
    for (const [index, tag] of commandTags(response).entries()) {
      const statement = statements[index]
      pending.push(...statement?.changes ?? [])
      if (tag === 'COMMIT')
        apply()
      else if (tag === 'ROLLBACK' && statement?.rollbackToSavepoint !== true)
        pending = []
    }
    if (!hasErrorResponse(response))
      apply()
  }

  /** At ReadyForQuery: an implicit transaction commits unless an error rolled it back. */
  private settleListens(status: TransactionStatusCode) {
    if (status === TransactionStatus.Idle) {
      if (this.listenBatchFailed) {
        this.pendingListenOps = []
      }
      else {
        this.commitListens()
      }
    }
    this.listenBatchFailed = false
  }

  private commitListens() {
    if (this.listenChannels.record(this, this.pendingListenOps)) {
      this.relistenPending = true
    }
    this.pendingListenOps = []
  }

  private async relisten(db: Database) {
    this.relistenPending = false
    const channels = this.listenChannels.channels()
    if (channels.length > 0) {
      await db.query(channels.map(channel => `LISTEN ${quoteIdent(channel)}`).join('; '))
    }
  }

  /** Answers an error thrown by the engine for `msg`, without ReadyForQuery. Returns false when the connection is ending. */
  private answerEngineError(msg: FrontendMessage, error: unknown) {
    const text = error instanceof Error
      ? error.message
      : inspect(error, { depth: 2 })
    const refused = startupRefusal(error)
    if (refused !== null) {
      // Postgres refuses the connection at startup; here its first message gets the FATAL.
      this.log('startup setting refused, closing:', refused.text)
      void this.terminate(refused.code, refused.text).catch((terminateError: unknown) => {
        this.logger.error(`[#${this.id}] could not terminate connection:`, terminateError)
        this.socket.destroy()
      })
      return false
    }
    if (error instanceof SidegresError && error.code === 'SESSION_RESTORE_FAILED') {
      // Logged by the database; for the client an error of its own (invalid_authorization_specification).
      this.write(errorResponse(text, { code: '28000' }))
    }
    else {
      this.logger.error(`[#${this.id}] PGlite error (message type ${String.fromCharCode(msg.raw[0] ?? 0)}):`, text)
      // An engine exit may carry its cause's SQLSTATE, such as 53100 for a full disk.
      const details = engineErrorDetails.safeParse(error instanceof SidegresError
        ? error.details
        : undefined)
      // A stopped engine is explained in full; other engine errors keep the `pglite:` mark.
      const exited = error instanceof SidegresError && error.code === 'PGLITE_EXITED'
      this.write(errorResponse(exited
        ? text
        : `pglite: ${text}`, details.success
        ? { code: details.data.sqlState }
        : {}))
    }
    return true
  }

  private trackUnnamedPortal(msg: FrontendMessage, response: Buffer) {
    if (msg.type === FrontendMessageType.Query || (msg.type === FrontendMessageType.Bind && msg.portal === ''))
      this.unnamedPortalSuspended = false
    else if (msg.type === FrontendMessageType.Execute && msg.portal === '')
      this.unnamedPortalSuspended = hasBackendMessage(response, BackendMessageType.PortalSuspended)
  }

  /** The statement ran, but its answer was dropped: the client gets 54000 and the real transaction status. */
  private async answerTooLarge(db: Database, msg: FrontendMessage, error: ResultTooLargeError): Promise<ExecutionResult> {
    this.logger.warn(`[#${this.id}] ${error.message}: ${this.loggedSql}`)
    const raise = () => db.exec(refusalQuery(error.message, PROGRAM_LIMIT_EXCEEDED_SQLSTATE).raw)
    if (!endsBatch(msg)) {
      // Like a failed Execute: fail the batch's transaction (not a lender's), and skip the rest of the batch up to Sync.
      if (!this.sharing.isBorrowing) {
        await raise()
      }
      this.write(errorResponse(error.message, { code: PROGRAM_LIMIT_EXCEEDED_SQLSTATE }))
      this.awaitingSync = true
      return { status: null, failed: true }
    }
    let status = error.status ?? this.transactionStatus
    if (status === TransactionStatus.InTransaction && !this.sharing.isBorrowing) {
      // Postgres fails the open transaction; the statement itself already ran and only a rollback undoes it.
      const response = await raise()
      this.write(response)
      status = readFinalStatus(response) ?? TransactionStatus.FailedTransaction
      return { status, failed: true }
    }
    this.write(errorResponse(error.message, { code: PROGRAM_LIMIT_EXCEEDED_SQLSTATE }))
    if (this.sharing.isBorrowing) {
      await this.endBorrow(db, true)
      status = TransactionStatus.Idle
    }
    this.write(readyForQuery(status))
    return { status, failed: true }
  }

  private endBorrow(db: Database, rollback: boolean) {
    return this.sharing.end(db, {
      rollback,
      closePortals: () => this.statements.closePortals(db),
    })
  }

  /**
   * Inside a transaction loan the server answers the borrower's own transaction control: its `BEGIN` opened the loan
   * (savepoint already taken), `COMMIT` releases the savepoint, `ROLLBACK` (or `COMMIT` after an error) rolls back to it.
   */
  private async answerLoanControl(db: Database, control: TransactionControl): Promise<ExecutionResult> {
    if (control === 'begin') {
      this.write(Buffer.concat([
        commandComplete('BEGIN'),
        readyForQuery(TransactionStatus.InTransaction),
      ]))
      return { status: TransactionStatus.InTransaction, failed: false }
    }
    const rollback = control === 'rollback' || this.transactionStatus === TransactionStatus.FailedTransaction
    await this.endBorrow(db, rollback)
    this.write(Buffer.concat([
      commandComplete(rollback ? 'ROLLBACK' : 'COMMIT'),
      readyForQuery(TransactionStatus.Idle),
    ]))
    return { status: TransactionStatus.Idle, failed: false }
  }

  private snapshotEffect(msg: FrontendMessage): SnapshotEffect {
    if (msg.type === FrontendMessageType.Query)
      return snapshotEffect(msg.sql)
    if (msg.type === FrontendMessageType.Execute) {
      const sql = this.statements.portalSql(msg.portal)
      return sql === undefined
        ? 'unchanged'
        : snapshotEffect(sql)
    }
    return msg.type === FrontendMessageType.FunctionCall
      ? 'taken'
      : 'unchanged'
  }

  /** Keeps the lock until the backend is idle again: an open transaction, unfinished batch or COPY keep it. */
  private leaveDatabase(db: Database, status: TransactionStatusCode | null, failed: boolean) {
    if (this.sharing.isBorrowing) {
      return
    }
    if (status === TransactionStatus.Idle) {
      this.unnamedPortalSuspended = false
      this.snapshotTaken = false
      this.statements.transactionEnded()
      this.queries.transactionEnded()
      this.sharing.transactionEnded()
      db.lock.release(this)
    }
    else if (status === TransactionStatus.InTransaction && !failed) {
      db.lock.markOwnerIdleInTransaction({
        transaction: db.lock.borrowingEnabled && this.sharing.lendsTransaction,
        // The loan reads the catalog: as the transaction's first snapshot, it would fix the snapshot and isolation level.
        metadata: (db.lock.borrowingEnabled || !this.unnamedPortalSuspended) && (this.snapshotTaken || 'delayed'),
      })
    }
  }

  close() {
    this.closing ??= this.cleanup().finally(() => this.registry.remove(this))
    return this.closing
  }

  private async cleanup() {
    this.closed = true
    this.clearStartupTimer()
    this.clearIdleTimer()
    this.clearPartialFrameTimer()
    this.frameBudget.release(this)
    this.clearOverBudgetTimer()
    this.advisoryLocks.releaseAll(this)
    this.lifetime.abort()
    this.log('disconnected')
    // Lets a running message or startup finish; queued ones see `closed`.
    await this.queue.catch(() => {})
    const db = this.db
    if (!db) {
      return
    }
    if (this.ownsDb) {
      await db.close().catch(() => {})
      this.shadow.release()
      return
    }
    if (this.sessionAbandoned) {
      this.listenChannels.release(this)
      // A message that waited during the swap may have been handed the lock since. A loan ends without SQL.
      db.lock.endBorrow(this)
      db.lock.release(this)
      return
    }
    if (this.sharing.isBorrowing) {
      await this.endBorrow(db, true)
    }
    if (!this.usedDatabase) {
      this.listenChannels.release(this)
      db.lock.release(this)
      return
    }
    const wasOwner = db.lock.owner === this
    // Cleanup needs the PGlite session: waits here if another connection owns it.
    await db.lock.acquire(this)
    try {
      if (wasOwner) {
        await this.rollbackOpenWork(db)
      }
      // Under the lock: no other connection can listen to a channel between the check and the UNLISTEN.
      const orphaned = this.listenChannels.release(this)
      if (orphaned.length > 0) {
        await db.query(orphaned.map(channel => `UNLISTEN ${quoteIdent(channel)}`).join('; '))
      }
      await this.statements.deallocateAll(db)
      await db.resetSession()
    }
    catch (error) {
      // Logged once by the server already.
      if (!(error instanceof SidegresError && error.code === 'PGLITE_EXITED'))
        this.logger.error(`[#${this.id}] cleanup failed:`, error)
    }
    db.lock.release(this)
  }

  private async rollbackOpenWork(db: Database) {
    if (this.batchInDatabase) {
      // Like Postgres, a disconnect rolls the batch back.
      await db.exec(ABORT_BATCH)
    }
    // Finish a half-sent extended-protocol batch first.
    const status = readFinalStatus(await db.exec(sync()))
    if (status !== TransactionStatus.Idle) {
      await db.query('ROLLBACK')
      this.log('rolled back open transaction')
    }
  }
}
