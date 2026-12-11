import type { PGlite } from '@electric-sql/pglite'
import type { Logger } from '../../logger.ts'
import type { NumberedStatement } from '../sql/apply.ts'
import type { OperationContext } from '../TransferService.ts'
import { Buffer } from 'node:buffer'
import { open } from 'node:fs/promises'
import { z } from 'zod'
import { SidegresError } from '../../errors.ts'
import { assertSafeStatement, errorMessage, isTransactionControl, readText, statementFailed } from '../sql/apply.ts'
import { readScript } from '../sql/ScriptReader.ts'
import { DELTA_HEADER } from './DeltaWriter.ts'
import { schemaFingerprint } from './fingerprint.ts'
import { quoteIdent } from './identifiers.ts'

export type OnConflict = 'error' | 'update' | 'skip'

export interface DeltaFileHeader {
  baseline: string | null
  fingerprint: string | null
  created: string | null
}

export interface ApplyDeltaOptions {
  context: OperationContext
  logger: Logger
  /** Result of `deltaExclusions()`, for the fingerprint of the target. */
  excluded: readonly string[]
  onConflict?: OnConflict
  /** A fingerprint mismatch throws `SCHEMA_MISMATCH` instead of warning. */
  strict?: boolean
  progressEvery?: number
  beforeCommit?: () => Promise<void>
}

export interface ApplyDeltaResult {
  /** Statements executed, including `SET LOCAL` and `setval`; the file's `BEGIN` / `COMMIT` are not counted. */
  statementCount: number
  /** `INSERT`, `UPDATE`, `DELETE` that affected a row. */
  appliedCount: number
  /** Statements that affected no row (`update` and `skip` only). */
  skippedCount: number
  /** `INSERT`s that updated an existing row (`update` only). */
  upsertedCount: number
}

const HEADER_BYTES = 4096
const PROGRESS_EVERY = 10_000
const MAX_REPORTED_KEY = 200
const IDENT = `(?:"(?:[^"]|"")*"|[a-z_][\\w$]*)`
const QUALIFIED = `${IDENT}(?:\\.${IDENT})?`
const INSERT = new RegExp(`^INSERT\\s+INTO\\s+(${QUALIFIED})`, 'i')
const UPDATE = new RegExp(`^UPDATE\\s+(?:ONLY\\s+)?(${QUALIFIED})`, 'i')
const DELETE = new RegExp(`^DELETE\\s+FROM\\s+(?:ONLY\\s+)?(${QUALIFIED})`, 'i')
const ROLLBACK = /^(?:ROLLBACK|ABORT|PREPARE\s+TRANSACTION|COMMIT\s+PREPARED)\b/i
// DeltaWriter emits one literal sequence name, bigint value, and boolean.
const GENERATED_SETVAL = /^SELECT pg_catalog\.setval\((?:E'(?:''|\\[\s\S]|[^'\\])*'|'(?:''|[^'])*'|NULL), -?\d+, (?:true|false)\)$/
const UNIQUE_VIOLATION = '23505'

const conflictColumnsSql = `
SELECT a.attname AS name, a.attidentity = 'a' AS identity_always, EXISTS (
  SELECT 1 FROM pg_index i WHERE i.indrelid = a.attrelid AND i.indisprimary AND a.attnum = ANY (i.indkey)
) AS primary_key
FROM pg_attribute a
WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
ORDER BY a.attnum`

const columnRow = z.object({
  name: z.string(),
  identity_always: z.boolean(),
  primary_key: z.boolean(),
})
const upsertRow = z.object({
  upserted: z.boolean(),
})
const databaseError = z.object({
  code: z.string().optional(),
  detail: z.string().optional(),
  schema: z.string().optional(),
  table: z.string().optional(),
})
/**
 * Enabled user triggers of tables (root ones: altering a partitioned table recurses). A delta never writes to a view, and
 * `ALTER TABLE` cannot disable an `INSTEAD OF` trigger on one. `ENABLE ALWAYS` and `ENABLE REPLICA` triggers
 * are left as they are.
 */
const USER_TRIGGERS_SQL = `SELECT format('%I.%I', n.nspname, c.relname) AS "table", quote_ident(t.tgname) AS "name"
  FROM pg_catalog.pg_trigger t
  JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE NOT t.tgisinternal AND t.tgenabled = 'O' AND c.relkind IN ('r', 'p', 'f')
    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  ORDER BY 1, 2`
const triggerRow = z.object({
  table: z.string(),
  name: z.string(),
})

async function readHead(file: string) {
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(HEADER_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, HEADER_BYTES, 0)
    return buffer.subarray(0, bytesRead).toString('utf8')
  }
  finally {
    await handle.close()
  }
}

function headerLines(head: string) {
  return head.replace(/^\uFEFF/, '').split(/\r?\n/)
}

/** The first line marks a delta file. */
export async function isDeltaFile(file: string) {
  return headerLines(await readHead(file))[0]?.trimEnd() === DELTA_HEADER
}

export async function readDeltaHeader(file: string): Promise<DeltaFileHeader> {
  const header: DeltaFileHeader = { baseline: null, fingerprint: null, created: null }
  for (const line of headerLines(await readHead(file)).slice(1)) {
    if (!line.startsWith('--'))
      break
    const match = /^--\s*(baseline|schema|created):(.*)$/.exec(line)
    if (match?.[1] === 'baseline')
      header.baseline = match[2]?.trim() ?? null
    else if (match?.[1] === 'schema')
      header.fingerprint = match[2]?.trim() ?? null
    else if (match?.[1] === 'created')
      header.created = match[2]?.trim() ?? null
  }
  return header
}

function whereClause(sql: string, last: boolean) {
  const index = last
    ? sql.lastIndexOf(' WHERE ')
    : sql.indexOf(' WHERE ')
  return index < 0
    ? ''
    : sql.slice(index + ' WHERE '.length).slice(0, MAX_REPORTED_KEY)
}

function noRow(statement: NumberedStatement, kind: string, table: string, key: string) {
  return new SidegresError('IMPORT_FAILED', `Statement ${statement.number} (line ${statement.line}): ${kind} on ${table} affected no row (key ${key}); the target differs from the delta's baseline. Use --on-conflict update or skip to continue past such rows`, {
    details: {
      statement: statement.number,
      line: statement.line,
      table,
      key,
      sql: statement.sql.slice(0, 500),
    },
  })
}

function duplicateKey(statement: NumberedStatement, statementTable: string, error: unknown) {
  const parsed = databaseError.safeParse(error)
  const key = parsed.success
    ? parsed.data.detail ?? ''
    : ''
  // The violated key may belong to another table, e.g. one a trigger writes to.
  const table = parsed.success && parsed.data.table !== undefined
    ? `${quoteIdent(parsed.data.schema ?? 'public')}.${quoteIdent(parsed.data.table)}`
    : statementTable
  return new SidegresError('IMPORT_FAILED', `Statement ${statement.number} (line ${statement.line}): duplicate key in ${table}: ${(key || errorMessage(error)).replace(/\.$/, '')}. Use --on-conflict update or skip to continue past such rows`, {
    cause: error,
    details: {
      statement: statement.number,
      line: statement.line,
      table,
      key,
      sql: statement.sql.slice(0, 500),
      error: errorMessage(error),
    },
  })
}

function isUniqueViolation(error: unknown) {
  const parsed = databaseError.safeParse(error)
  return parsed.success && parsed.data.code === UNIQUE_VIOLATION
}

class DeltaApplier {
  readonly result: ApplyDeltaResult = {
    statementCount: 0,
    appliedCount: 0,
    skippedCount: 0,
    upsertedCount: 0,
  }

  private readonly pglite: PGlite
  private readonly mode: OnConflict
  private readonly conflictClauses = new Map<string, string | null>()

  constructor(pglite: PGlite, mode: OnConflict) {
    this.pglite = pglite
    this.mode = mode
  }

  async run(statement: NumberedStatement) {
    const insert = INSERT.exec(statement.sql)
    if (insert?.[1] !== undefined) {
      await this.insert(statement, insert[1])
      return
    }
    const update = UPDATE.exec(statement.sql)
    const remove = update === null
      ? DELETE.exec(statement.sql)
      : null
    const table = update?.[1] ?? remove?.[1]
    const { affectedRows } = await this.pglite.query(statement.sql)
    this.result.statementCount++
    if (table === undefined)
      return
    if ((affectedRows ?? 0) > 0) {
      this.result.appliedCount++
      return
    }
    if (this.mode === 'error') {
      throw noRow(statement, update === null
        ? 'DELETE'
        : 'UPDATE', table, whereClause(statement.sql, update !== null))
    }
    this.result.skippedCount++
  }

  private async insert(statement: NumberedStatement, table: string) {
    if (this.mode === 'error') {
      try {
        await this.pglite.query(statement.sql)
      }
      catch (error) {
        throw isUniqueViolation(error)
          ? duplicateKey(statement, table, error)
          : error
      }
      this.result.statementCount++
      this.result.appliedCount++
      return
    }
    const clause = this.mode === 'skip'
      ? ' ON CONFLICT DO NOTHING'
      : await this.upsertClause(table)
    const { rows, affectedRows } = await this.pglite.query<unknown>(`${statement.sql}${clause ?? ''}`)
    this.result.statementCount++
    if ((affectedRows ?? 0) === 0 && rows.length === 0) {
      this.result.skippedCount++
      return
    }
    this.result.appliedCount++
    if (rows.some(row => upsertRow.parse(row).upserted))
      this.result.upsertedCount++
  }

  /** `ON CONFLICT (<pk>) DO UPDATE SET <other> = EXCLUDED.<other>`; `null` for a table without a primary key. */
  private async upsertClause(table: string) {
    const cached = this.conflictClauses.get(table)
    if (cached !== undefined)
      return cached
    const { rows } = await this.pglite.query<unknown>(conflictColumnsSql, [table])
    const columns = rows.map(row => columnRow.parse(row))
    const key = columns.filter(column => column.primary_key).map(column => quoteIdent(column.name))
    // `GENERATED ALWAYS` identity columns can only be set to DEFAULT by an update.
    const others = columns.filter(column => !column.primary_key && !column.identity_always).map(column => quoteIdent(column.name))
    const clause = key.length === 0
      ? null
      : others.length === 0
        ? ` ON CONFLICT (${key.join(', ')}) DO NOTHING`
        : ` ON CONFLICT (${key.join(', ')}) DO UPDATE SET ${others.map(column => `${column} = EXCLUDED.${column}`).join(', ')} RETURNING (xmax::text <> '0') AS upserted`
    this.conflictClauses.set(table, clause)
    return clause
  }
}

async function checkFingerprint(pglite: PGlite, file: string, options: ApplyDeltaOptions) {
  const header = await readDeltaHeader(file)
  const target = await schemaFingerprint(pglite, options.excluded)
  if (header.fingerprint === target)
    return
  const message = `The schema of ${file} (${header.fingerprint ?? 'none'}) differs from the database (${target}); apply the same migrations to both sides`
  if (options.strict) {
    throw new SidegresError('SCHEMA_MISMATCH', message, {
      details: { file, expected: header.fingerprint, found: target },
    })
  }
  options.logger.warn(message)
}

/**
 * Applies a delta file statement by statement in one transaction, with row checks per `onConflict`. The file's own
 * `BEGIN` / `COMMIT` are dropped. Validate before executing the generated, nontransactional sequence updates.
 */
export async function applyDelta(pglite: PGlite, file: string, options: ApplyDeltaOptions): Promise<ApplyDeltaResult> {
  const { context } = options
  const progressEvery = options.progressEvery ?? PROGRESS_EVERY
  await checkFingerprint(pglite, file, options)
  const applier = new DeltaApplier(pglite, options.onConflict ?? 'error')
  const sequenceUpdates: NumberedStatement[] = []
  let number = 0
  let reported = 0

  async function run(statement: NumberedStatement) {
    try {
      await applier.run(statement)
    }
    catch (error) {
      throw error instanceof SidegresError
        ? error
        : statementFailed(statement, error)
    }
    const count = applier.result.statementCount
    if (count % progressEvery === 0 && count !== reported) {
      reported = count
      context.progress('apply', count)
    }
  }

  await pglite.exec('BEGIN')
  try {
    // The delta holds the effects of triggers already (audit rows, counters): firing them again would duplicate them.
    // Disabled inside the transaction only, so a rollback re-enables them. Foreign keys stay checked.
    const triggers = (await pglite.query<unknown>(USER_TRIGGERS_SQL)).rows.map(row => triggerRow.parse(row))
    for (const trigger of triggers) {
      // ONLY: each relation (partition clones included) keeps its own mode; recursion would overwrite a partition's.
      await pglite.exec(`ALTER TABLE ONLY ${trigger.table} DISABLE TRIGGER ${trigger.name}`)
    }
    for await (const item of readScript(readText(file))) {
      number++
      if (item.kind === 'copy')
        throw statementFailed({ number, line: item.line, sql: item.sql }, new Error('COPY is not part of a delta file'))
      if (isTransactionControl(item.sql))
        continue
      const statement = { number, line: item.line, sql: item.sql }
      assertSafeStatement(statement, { delta: true })
      if (ROLLBACK.test(item.sql))
        throw statementFailed(statement, new Error('transaction control other than BEGIN / COMMIT is not supported in a delta'))
      context.checkAborted()
      if (GENERATED_SETVAL.test(item.sql)) {
        sequenceUpdates.push(statement)
        continue
      }
      const firstSequence = sequenceUpdates[0]
      if (firstSequence !== undefined) {
        throw statementFailed(firstSequence, new Error('Generated sequence updates must be at the end of a delta'))
      }
      await run(statement)
    }
    context.checkAborted()
    try {
      await options.beforeCommit?.()
      // Deferred checks must run before setval, and ALTER TABLE refuses a table with pending trigger events.
      if (sequenceUpdates.length > 0 || triggers.length > 0) {
        await pglite.exec('SET CONSTRAINTS ALL IMMEDIATE')
      }
    }
    catch (error) {
      throw error instanceof SidegresError
        ? error
        : new SidegresError('IMPORT_FAILED', `Delta validation failed for ${file}: ${errorMessage(error)}`, { cause: error })
    }
    context.checkAborted()
    for (const statement of sequenceUpdates) {
      await run(statement)
    }
    for (const trigger of triggers) {
      await pglite.exec(`ALTER TABLE ONLY ${trigger.table} ENABLE TRIGGER ${trigger.name}`)
    }
    await pglite.exec('COMMIT')
  }
  catch (error) {
    await pglite.exec('ROLLBACK')
    throw error
  }
  return applier.result
}
