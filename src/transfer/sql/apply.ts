import type { PGlite } from '@electric-sql/pglite'
import type { OperationContext } from '../TransferService.ts'
import type { ScriptItem } from './ScriptReader.ts'
import { createReadStream } from 'node:fs'
import { SidegresError } from '../../errors.ts'
import { findUnsupportedConversion } from '../../server/conversionGuard.ts'
import { findUnsupportedCopy, findUnsupportedCopyEncoding } from '../../server/copyGuard.ts'
import { findLowLevelObject } from '../../server/lowLevelGuard.ts'
import { findRefusedSetting } from '../../server/settingsGuard.ts'
import { changesSubscription, SUBSCRIPTION_ERROR } from '../../server/subscriptionGuard.ts'
import { plainClientEncodingSet, ScriptSource } from './scriptEncoding.ts'
import { readScript } from './ScriptReader.ts'

export interface ApplySqlOptions {
  context: OperationContext
  /** Name `\connect` lines may target. */
  database?: string
  /** Statements per `exec` call. */
  batchStatements?: number
  /** Characters per `exec` call. */
  batchChars?: number
  /** A progress event with the applied statement count after this many statements. */
  progressEvery?: number
  /** A failing `SET` or `SELECT pg_catalog.set_config(…)` is skipped (reported through `onSkipped`) instead of aborting. */
  tolerateSet?: boolean
  onSkipped?: (statement: NumberedStatement, error: unknown) => void
  beforeCommit?: () => Promise<void>
  /** Custom settings (`prefix.name`) set transaction-locally with `set_config(…, true)` right after `BEGIN`. */
  settings?: Readonly<Record<string, string>>
  /** The caller owns an open transaction: no `BEGIN` / `COMMIT`, and no `ROLLBACK` on failure. */
  outerTransaction?: boolean
}

export interface ApplySqlResult {
  statementCount: number
  /** Statements skipped under `tolerateSet`. */
  skippedCount: number
}

export interface NumberedStatement {
  number: number
  line: number
  sql: string
}

const MAX_REPORTED_SQL = 500
const PROGRESS_EVERY = 10_000
const BATCH_SAVEPOINT = 'sidegres_batch'
const SETTING_SAVEPOINT = 'sidegres_setting'
const SETTING = /^(?:SET\s+(?!(?:LOCAL\s+)?TRANSACTION\b|CONSTRAINTS\b)|SELECT\s+(?:pg_catalog\s*\.\s*)?set_config\s*\()/i
const TRANSACTION_START = /^(?:BEGIN|START\s+TRANSACTION)(?:\s+(?:WORK|TRANSACTION|ISOLATION|READ|NOT|DEFERRABLE)\b[\s\S]*)?$/i
const TRANSACTION_END = /^(?:COMMIT|END)\b(?!\s+PREPARED\b)/i
const TRANSACTION_ABORT = /^(?:(?:ROLLBACK|ABORT)\b(?!\s+(?:(?:WORK|TRANSACTION)\s+)?TO\b)|COMMIT\s+PREPARED\b|PREPARE\s+TRANSACTION\b)/i
const BINARY_PREFIX = /^COPY\s+BINARY\b/i
const BINARY_OPTION = /^\s*(?:WITH\s+)?(?:BINARY\b|\([^)]*\bFORMAT\s+'?binary\b)/i
const SCRIPT_SAVEPOINT = /^(?:SAVEPOINT|RELEASE|ROLLBACK\s+(?:(?:WORK|TRANSACTION)\s+)?TO)\b/i
const FROM_STDIN = /\bFROM\s+STDIN\b/i
/** A custom setting `prefix.name[.more]`: every part starts with a letter or underscore. */
export const SETTING_NAME = /^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)+$/

export async function* readText(file: string): AsyncGenerator<string> {
  for await (const chunk of createReadStream(file, { encoding: 'utf8' })) {
    if (typeof chunk === 'string') {
      yield chunk
    }
  }
}

export function errorMessage(error: unknown) {
  return error instanceof Error
    ? error.message
    : String(error)
}

export function statementFailed(statement: NumberedStatement, error: unknown) {
  const sql = statement.sql.slice(0, MAX_REPORTED_SQL)
  const reason = errorMessage(error)
  return new SidegresError(
    'IMPORT_FAILED',
    `Statement ${statement.number} (line ${statement.line}) failed: ${reason}\n${sql}`,
    {
      cause: error,
      details: {
        statement: statement.number,
        line: statement.line,
        sql,
        error: reason,
      },
    },
  )
}

/** Throws `USAGE` unless every name is a custom setting (`prefix.name`, lower case). */
export function checkSettingNames(settings: Readonly<Record<string, string>>) {
  for (const name of Object.keys(settings)) {
    if (!SETTING_NAME.test(name)) {
      throw new SidegresError('USAGE', `Invalid setting name ${JSON.stringify(name)}: expected a custom setting like demo.target_date`, {
        details: { setting: name },
      })
    }
  }
}

/** Ordered `set_config(…, true)` writes in the open transaction; validate the names before opening it. */
export async function applyLocalSettings(pglite: Pick<PGlite, 'query'>, settings: Readonly<Record<string, string>>) {
  for (const [name, value] of Object.entries(settings))
    await pglite.query('SELECT set_config($1, $2, true)', [name, value])
}

export function isTransactionControl(sql: string) {
  return TRANSACTION_START.test(sql) || TRANSACTION_END.test(sql)
}

/** `BEGIN`/`COMMIT` and `ROLLBACK`/`PREPARE TRANSACTION`: statements that open or end a transaction. */
export function isTransactionBoundary(sql: string) {
  return isTransactionControl(sql) || TRANSACTION_ABORT.test(sql)
}

/**
 * The wire path's guards for statements that end the PGlite engine: `COPY … PROGRAM`, a `COPY … FROM STDIN` the reader did
 * not see as one (`copyData` = it did, with its data), an encoding conversion PGlite cannot run, a subscription, and a change of a protected setting (a client encoding other than UTF8, max_stack_depth, …).
 */
export function assertSafeStatement(statement: NumberedStatement, options: { copyData?: boolean, delta?: boolean } = {}) {
  const { copyData = false, delta = false } = options
  const copy = findUnsupportedCopy(statement.sql)
  if (copy === 'program') {
    throw statementFailed(statement, new Error('COPY … PROGRAM is not supported in an import'))
  }
  if (copy === 'stdin' && !copyData) {
    throw statementFailed(statement, new Error('COPY … FROM STDIN is only supported as a statement of its own, followed by its data lines and \\.'))
  }
  const copyEncoding = findUnsupportedCopyEncoding(statement.sql)
  if (copyEncoding !== null) {
    throw statementFailed(statement, new Error(`COPY with ENCODING ${copyEncoding === ''
      ? ''
      : `"${copyEncoding}" `}is not supported in an import: PGlite cannot run encoding conversions`))
  }
  if (changesSubscription(statement.sql)) {
    throw statementFailed(statement, new Error(SUBSCRIPTION_ERROR))
  }
  const lowLevel = findLowLevelObject(statement.sql)
  if (lowLevel !== null) {
    throw statementFailed(statement, new Error(lowLevel))
  }
  const conversion = findUnsupportedConversion(statement.sql)
  if (conversion !== null) {
    throw statementFailed(statement, new Error(conversion))
  }
  const refused = findRefusedSetting(statement.sql)
  if (refused !== null) {
    throw statementFailed(statement, new Error(delta
      ? `${refused} (not supported in a delta: deltas are always UTF8)`
      : refused))
  }
}

function isBinaryCopy(sql: string) {
  const stdin = FROM_STDIN.exec(sql)
  return BINARY_PREFIX.test(sql) || (stdin !== null && BINARY_OPTION.test(sql.slice(stdin.index + stdin[0].length)))
}

function copyFromBlob(item: Extract<ScriptItem, { kind: 'copy' }>, number: number) {
  const statement = { number, line: item.line, sql: item.sql }
  assertSafeStatement(statement, { copyData: true })
  if (isBinaryCopy(item.sql)) {
    throw statementFailed(statement, new Error('binary COPY is not supported; dump the data in text format'))
  }
  return {
    ...statement,
    sql: item.sql.replace(FROM_STDIN, 'FROM \'/dev/blob\''),
  }
}

class Applier {
  private batch: NumberedStatement[] = []
  private batchChars = 0
  private readonly pglite: PGlite
  private readonly maxStatements: number
  private readonly maxChars: number

  constructor(pglite: PGlite, options: ApplySqlOptions) {
    this.pglite = pglite
    this.maxStatements = options.batchStatements ?? 1000
    this.maxChars = options.batchChars ?? 1024 * 1024
  }

  async add(statement: NumberedStatement) {
    this.batch.push(statement)
    this.batchChars += statement.sql.length
    if (this.batch.length >= this.maxStatements || this.batchChars >= this.maxChars) {
      await this.flush()
    }
  }

  async flush() {
    const batch = this.batch
    if (batch.length === 0) {
      return
    }
    this.batch = []
    this.batchChars = 0
    const body = batch.map(statement => `${statement.sql};\n`).join('')
    try {
      await this.pglite.exec(`SAVEPOINT ${BATCH_SAVEPOINT};\n${body}RELEASE SAVEPOINT ${BATCH_SAVEPOINT};`)
    }
    catch (error) {
      await this.pglite.exec(`ROLLBACK TO SAVEPOINT ${BATCH_SAVEPOINT}`)
      for (const statement of batch) {
        try {
          await this.pglite.exec(statement.sql)
        }
        catch (statementError) {
          throw statementFailed(statement, statementError)
        }
      }
      const [first] = batch
      throw first
        ? statementFailed(first, error)
        : error
    }
  }

  /** Outside any batch: a script savepoint inside the batch savepoint would be released with it. */
  async single(statement: NumberedStatement) {
    await this.flush()
    try {
      await this.pglite.exec(statement.sql)
    }
    catch (error) {
      throw statementFailed(statement, error)
    }
  }

  /** On failure the statement is rolled back to before it and the error returned. */
  async tolerant(statement: NumberedStatement): Promise<{ ok: true } | { ok: false, error: unknown }> {
    await this.flush()
    await this.pglite.exec(`SAVEPOINT ${SETTING_SAVEPOINT}`)
    try {
      await this.pglite.exec(statement.sql)
      await this.pglite.exec(`RELEASE SAVEPOINT ${SETTING_SAVEPOINT}`)
      return { ok: true }
    }
    catch (error) {
      await this.pglite.exec(`ROLLBACK TO SAVEPOINT ${SETTING_SAVEPOINT}; RELEASE SAVEPOINT ${SETTING_SAVEPOINT}`)
      return { ok: false, error }
    }
  }

  async copy(statement: NumberedStatement, data: Uint8Array<ArrayBuffer>) {
    await this.flush()
    try {
      await this.pglite.exec(statement.sql, {
        blob: new Blob([data]),
      })
    }
    catch (error) {
      throw statementFailed(statement, error)
    }
  }
}

/**
 * Runs a SQL script in one transaction. A plain `SET client_encoding` / `SET NAMES` is not run: the rest of the file is
 * transcoded to UTF8 instead, because PGlite exits converting text to other client encodings. The script's own `BEGIN` / `COMMIT` are dropped; `ROLLBACK` and two-phase commands
 * are refused. Plain statements go to `exec` in batches cut at statement boundaries; `COPY … FROM stdin` blocks are sent
 * as blobs. `settings` last until the transaction ends. On error the transaction is rolled back. The caller resets the session afterwards.
 */
export async function applySql(pglite: PGlite, file: string, options: ApplySqlOptions): Promise<ApplySqlResult> {
  const { context } = options
  const applier = new Applier(pglite, options)
  const progressEvery = options.progressEvery ?? PROGRESS_EVERY
  let number = 0
  let statementCount = 0
  let skippedCount = 0
  checkSettingNames(options.settings ?? {})
  const outer = options.outerTransaction === true
  if (!outer)
    await pglite.exec('BEGIN')
  try {
    await applyLocalSettings(pglite, options.settings ?? {})
    const source = new ScriptSource(file)
    for await (const item of readScript(source.text(), { database: options.database })) {
      number++
      if (item.kind === 'copy') {
        context.checkAborted()
        await applier.copy(copyFromBlob(item, number), item.data)
        statementCount++
        continue
      }
      if (isTransactionControl(item.sql)) {
        continue
      }
      if (TRANSACTION_ABORT.test(item.sql)) {
        throw statementFailed({ number, line: item.line, sql: item.sql }, new Error('transaction control other than BEGIN / COMMIT is not supported in an import'))
      }
      const statement = { number, line: item.line, sql: item.sql }
      const encoding = plainClientEncodingSet(item.sql)
      if (encoding !== null) {
        source.setEncoding(encoding)
        continue
      }
      assertSafeStatement(statement)
      if (options.tolerateSet && SETTING.test(item.sql)) {
        const outcome = await applier.tolerant(statement)
        if (!outcome.ok) {
          skippedCount++
          options.onSkipped?.(statement, outcome.error)
          continue
        }
      }
      else if (SCRIPT_SAVEPOINT.test(item.sql)) {
        await applier.single(statement)
      }
      else {
        await applier.add(statement)
      }
      statementCount++
      if (statementCount % 1000 === 0) {
        context.checkAborted()
      }
      if (statementCount % progressEvery === 0) {
        // Report what really ran, not what is queued.
        await applier.flush()
        context.progress('apply', statementCount)
      }
    }
    await applier.flush()
    context.checkAborted()
    if (options.beforeCommit) {
      await options.beforeCommit()
      context.checkAborted()
    }
    if (!outer)
      await pglite.exec('COMMIT')
  }
  catch (error) {
    if (!outer && pglite.isInTransaction()) {
      await pglite.exec('ROLLBACK')
    }
    throw error
  }
  return { statementCount, skippedCount }
}
