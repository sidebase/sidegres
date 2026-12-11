import type { SqlLexeme } from './sqlTokens.ts'
import { Buffer } from 'node:buffer'
import { SidegresError } from '../errors.ts'
import { BackendMessageType, commandComplete, cstr, int16, int32, message } from '../protocol/index.ts'
import { truncateIdentifier } from '../sql/identifiers.ts'
import { sqlLexemes, sqlTokens } from './sqlTokens.ts'

/**
 * Session advisory locks belong to the Postgres session, and all connections share PGlite's one session: a second
 * connection would get a lock the first one holds. Plain `SELECT pg_advisory_*(…)` statements are answered here instead,
 * with locks held per connection.
 */

type Level = 'session' | 'xact'
/** Parameters a statement may have in the protocol. */
const MAX_PARAMETERS = 65_535
export type Mode = 'exclusive' | 'shared'
type Operation = 'lock' | 'try' | 'unlock' | 'unlock_all'

export interface AdvisoryFunction {
  name: string
  operation: Operation
  level: Level
  mode: Mode
}

const FUNCTIONS = new Map<string, AdvisoryFunction>()
for (const level of ['session', 'xact'] satisfies Level[]) {
  const xact = level === 'xact'
    ? 'xact_'
    : ''
  for (const mode of ['exclusive', 'shared'] satisfies Mode[]) {
    const shared = mode === 'shared'
      ? '_shared'
      : ''
    const add = (name: string, operation: Operation) => FUNCTIONS.set(name, { name, operation, level, mode })
    add(`pg_advisory_${xact}lock${shared}`, 'lock')
    add(`pg_try_advisory_${xact}lock${shared}`, 'try')
    if (level === 'session')
      add(`pg_advisory_unlock${shared}`, 'unlock')
  }
}
FUNCTIONS.set('pg_advisory_unlock_all', {
  name: 'pg_advisory_unlock_all',
  operation: 'unlock_all',
  level: 'session',
  mode: 'exclusive',
})

/** Whether `name` (folded or quoted) is one of the advisory lock functions. */
export function isAdvisoryFunction(name: string) {
  return FUNCTIONS.has(name)
}

/** A key argument: an integer constant, NULL or a parameter (`$1`, 1-based). */
export type AdvisoryArgument = { value: bigint | null } | { parameter: number }

export interface AdvisoryCall {
  fn: AdvisoryFunction
  args: AdvisoryArgument[]
  /** Result column name: the alias, or the function name like Postgres. */
  column: string
}

const INTEGER = /^\d+$/
/** Past int8 in any case (19 digits): left to the engine, without converting a huge number. */
const MAX_KEY_DIGITS = 20
/** Stands for any integer text of more than MAX_KEY_DIGITS digits: out of every key range. */
const BEYOND_INT8 = 2n ** 64n
/** Casts a key may carry, with the largest constant each takes (`-5::int` casts 5, then negates, as in Postgres). */
const CASTS = new Map([
  ['bigint', 2n ** 63n - 1n],
  ['int8', 2n ** 63n - 1n],
  ['integer', 2n ** 31n - 1n],
  ['int', 2n ** 31n - 1n],
  ['int4', 2n ** 31n - 1n],
])

const BOOL_OID = 16
const INT8_OID = 20
const INT4_OID = 23
const VOID_OID = 2278
const INVALID_PARAMETER_VALUE = '22023'
const PROTOCOL_VIOLATION = '08P01'
/** Words that cannot be a bare column alias here; a select with them goes to the engine. */
const RESERVED_AFTER_COLUMN = new Set([
  'from',
  'where',
  'group',
  'having',
  'order',
  'limit',
  'offset',
  'union',
  'intersect',
  'except',
  'window',
  'into',
  'for',
  'fetch',
])
/** Calls one select may hold; more go to the engine. */
const MAX_ADVISORY_CALLS = 16
/** Lexemes of one call with cast keys and an alias, at most. */
const MAX_CALL_LEXEMES = 24

type Lexeme = Exclude<SqlLexeme, { kind: 'unreadable' }>

/** Reads one `[pg_catalog.]pg_advisory_*(key[, key]) [[AS] alias]` from `index`: the call and the index after it. */
function readCall(lexemes: Lexeme[], start: number): { call: AdvisoryCall, next: number } | null {
  let index = start
  const at = () => lexemes[index]
  const word = () => {
    const lexeme = at()
    return lexeme?.kind === 'word'
      ? lexeme.text.toLowerCase()
      : null
  }
  const punct = (text: string) => {
    const lexeme = at()
    if (lexeme?.kind === 'punct' && lexeme.text === text) {
      index++
      return true
    }
    return false
  }
  if (word() === 'pg_catalog' && lexemes[index + 1]?.kind === 'punct') {
    index++
    if (!punct('.'))
      return null
  }
  const fn = FUNCTIONS.get(word() ?? '')
  if (fn === undefined)
    return null
  index++
  if (!punct('('))
    return null
  const args: AdvisoryArgument[] = []
  while (!punct(')')) {
    if (args.length > 0 && !punct(','))
      return null
    const negative = punct('-')
    const lexeme = at()
    let argument: AdvisoryArgument
    if (!negative && lexeme?.kind === 'word' && lexeme.text.toLowerCase() === 'null') {
      argument = { value: null }
    }
    else if (lexeme?.kind === 'word' && INTEGER.test(lexeme.text)) {
      if (lexeme.text.replace(/^0+/, '').length > MAX_KEY_DIGITS)
        return null
      argument = {
        value: negative
          ? -BigInt(lexeme.text)
          : BigInt(lexeme.text),
      }
    }
    else if (!negative && lexeme?.kind === 'value' && !lexeme.literal && /^\$\d{1,5}$/.test(lexeme.text)) {
      const parameter = Number(lexeme.text.slice(1))
      // Postgres takes $1 to $65535; anything else goes to PGlite, which rejects it.
      if (parameter < 1 || parameter > MAX_PARAMETERS)
        return null
      argument = { parameter }
    }
    else {
      return null
    }
    index++
    while (punct(':')) {
      const max = punct(':')
        ? CASTS.get(word() ?? '')
        : undefined
      if (max === undefined)
        return null
      // Out of the cast's range: the engine reports it (22003).
      if ('value' in argument && argument.value !== null && (argument.value < 0n
        ? -argument.value
        : argument.value) > max) {
        return null
      }
      index++
    }
    args.push(argument)
  }
  const arityOk = fn.operation === 'unlock_all'
    ? args.length === 0
    : args.length === 1 || args.length === 2
  if (!arityOk)
    return null
  let column = fn.name
  const as = word() === 'as'
  if (as)
    index++
  const alias = at()
  // `FROM` and the like end the list; after AS any name is the alias.
  if ((alias?.kind === 'word' && !INTEGER.test(alias.text) && (as || !RESERVED_AFTER_COLUMN.has(alias.text.toLowerCase()))) || (alias?.kind === 'value' && !alias.literal && !alias.text.startsWith('$'))) {
    column = truncateIdentifier(alias.kind === 'word'
      ? alias.text.toLowerCase()
      : alias.text)
    index++
  }
  return {
    call: { fn, args, column },
    next: index,
  }
}

/** One parameter type per call position, or null when calls deduce different types for the same parameter. */
function deduceParameterTypes(calls: AdvisoryCall[]): number[] | null {
  const types = new Map<number, number>()
  for (const call of calls) {
    const type = call.args.length === 1
      ? INT8_OID
      : INT4_OID
    for (const argument of call.args) {
      if (!('parameter' in argument))
        continue
      if ((types.get(argument.parameter) ?? type) !== type)
        return null
      types.set(argument.parameter, type)
    }
  }
  const count = Math.max(0, ...types.keys())
  const distinct = new Set(types.values())
  const result: number[] = []
  for (let parameter = 1; parameter <= count; parameter++) {
    const type = types.get(parameter) ?? (distinct.size === 1
      ? [...distinct][0]
      : undefined)
    // An unused parameter between calls of both key kinds: its type is not clear.
    if (type === undefined)
      return null
    result.push(type)
  }
  return result
}

/**
 * The calls of `sql` if it is exactly one `SELECT call [[AS] alias] [, call [[AS] alias]]…`, each call a
 * `[pg_catalog.]pg_advisory_*(key[, key])` with constant or parameter keys; else null. Postgres runs them left to right.
 */
export function parseAdvisoryCalls(sql: string): AdvisoryCall[] | null {
  const lexemes: Lexeme[] = []
  for (const lexeme of sqlLexemes(sql)) {
    if (lexeme.kind === 'unreadable')
      return null
    lexemes.push(lexeme)
    // Short-circuit: these statements are tiny.
    if (lexemes.length > MAX_CALL_LEXEMES * MAX_ADVISORY_CALLS)
      return null
  }
  const first = lexemes[0]
  if (first?.kind !== 'word' || first.text.toLowerCase() !== 'select')
    return null
  const calls: AdvisoryCall[] = []
  let index = 1
  for (;;) {
    const read = readCall(lexemes, index)
    if (read === null || calls.length === MAX_ADVISORY_CALLS)
      return null
    calls.push(read.call)
    index = read.next
    const next = lexemes[index]
    if (next?.kind !== 'punct' || next.text !== ',')
      break
    index++
  }
  while (lexemes[index]?.kind === 'end')
    index++
  return index === lexemes.length && deduceParameterTypes(calls) !== null
    ? calls
    : null
}

/** A plain call whose keys are expressions, evaluated by the engine before the call is answered here. */
export interface AdvisoryExpressionCall {
  fn: AdvisoryFunction
  /** Key SQL, as written. */
  args: string[]
  column: string
}

const SPACE = /^\s+$/
const MAX_EXPRESSION_TOKENS = 1000
/** Functions a key may call: immutable or stable, without side effects (the usual key hashes of migration and job tools). */
const KEY_FUNCTIONS = new Set([
  'hashtext',
  'hashtextextended',
  'hashint4',
  'hashint8',
  'md5',
  'sha224',
  'sha256',
  'sha384',
  'sha512',
  'encode',
  'decode',
  'abs',
  'length',
  'lower',
  'upper',
  'concat',
  'substr',
  'current_database',
  'current_schema',
])
const KEY_TYPES = new Set([
  'smallint',
  'int2',
  'integer',
  'int',
  'int4',
  'bigint',
  'int8',
  'numeric',
  'decimal',
  'text',
  'varchar',
  'bytea',
  'bit',
  'varbit',
])
const KEY_OPERATOR = /^[-+*/%|]$/
const STRING_PREFIXES = new Set([
  'b',
  'x',
])

interface ExpressionToken { kind: string, text: string, start: number }

/** Whether `tokens` form a key built only of constants, casts, operators and KEY_FUNCTIONS: evaluating it has no effect. */
function isPureKey(tokens: readonly ExpressionToken[]) {
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    const next = tokens[index + 1]
    if (token === undefined)
      return false
    const text = token.text.toLowerCase()
    const adjacent = next !== undefined && next.start === token.start + token.text.length
    if (token.kind === 'number' || token.kind === 'literal' || text === '(' || text === ')' || text === ',' || KEY_OPERATOR.test(text))
      continue
    if (token.kind !== 'other')
      return false
    if (text === ':' && next?.text === ':') {
      const type = tokens[index + 2]
      if (type?.kind !== 'other' || !KEY_TYPES.has(type.text.toLowerCase()))
        return false
      index += 2
      continue
    }
    // B'…', X'…' and U&'…' string constants.
    if (STRING_PREFIXES.has(text) && adjacent && next.kind === 'literal')
      continue
    if (text === 'u' && adjacent && next.text === '&' && tokens[index + 2]?.kind === 'literal') {
      index++
      continue
    }
    if (text === 'null')
      continue
    if (text === 'pg_catalog' && next?.text === '.') {
      index++
      continue
    }
    if (!KEY_FUNCTIONS.has(text) || next?.text !== '(')
      return false
  }
  return true
}

/**
 * `sql` if it is exactly one `SELECT [pg_catalog.]pg_advisory_*(expr[, expr]) [[AS] alias]` whose keys are pure
 * expressions (see isPureKey), else null. Other keys (columns, subqueries, parameters, other functions) are left to the engine.
 */
export function parseAdvisoryExpressionCall(sql: string): AdvisoryExpressionCall | null {
  const tokens: ExpressionToken[] = []
  let offset = 0
  for (const token of sqlTokens(sql)) {
    if (token.kind === 'unterminated' || token.kind === 'parameter')
      return null
    if (token.kind !== 'comment' && !(token.kind === 'other' && SPACE.test(token.text)))
      tokens.push({ kind: token.kind, text: token.text, start: offset })
    // A key expression is short; this keeps a huge query from being collected.
    if (tokens.length > MAX_EXPRESSION_TOKENS)
      return null
    offset += token.text.length
  }
  let index = 0
  const is = (text: string) => tokens[index]?.kind === 'other' && tokens[index]?.text.toLowerCase() === text
  if (!is('select'))
    return null
  index++
  if (is('pg_catalog') && tokens[index + 1]?.text === '.')
    index += 2
  const fn = FUNCTIONS.get(tokens[index]?.kind === 'other'
    ? tokens[index]?.text.toLowerCase() ?? ''
    : '')
  index++
  if (fn === undefined || fn.operation === 'unlock_all' || !is('('))
    return null
  const args: string[] = []
  let start = (tokens[index]?.start ?? 0) + 1
  let first = index + 1
  let depth = 0
  for (index++; index < tokens.length; index++) {
    const token = tokens[index]
    if (token === undefined || token.kind !== 'other')
      continue
    if (token.text === '(') {
      depth++
    }
    else if (token.text === ')' && depth > 0) {
      depth--
    }
    else if (depth === 0 && (token.text === ',' || token.text === ')')) {
      if (!isPureKey(tokens.slice(first, index)))
        return null
      args.push(sql.slice(start, token.start).trim())
      start = token.start + 1
      first = index + 1
      if (token.text === ')')
        break
    }
  }
  index++
  if (args.length === 0 || args.length > 2 || args.includes(''))
    return null
  let column = fn.name
  if (is('as'))
    index++
  const alias = tokens[index]
  if (alias?.kind === 'identifier' || (alias?.kind === 'other' && /^[A-Z_\P{ASCII}]/iu.test(alias.text))) {
    column = truncateIdentifier(alias.kind === 'identifier'
      ? alias.text.slice(1, -1).replaceAll('""', '"')
      : alias.text.toLowerCase())
    index++
  }
  while (is(';'))
    index++
  return index === tokens.length
    ? { fn, args, column }
    : null
}

/** The SQL that evaluates the keys of `call` as Postgres would pass them: one bigint, or two integers. */
export function advisoryKeysQuery(call: AdvisoryExpressionCall) {
  const add = call.args.length === 1
    ? 'int8pl'
    : 'int4pl'
  return `SELECT ${call.args.map(arg => `pg_catalog.${add}((${arg}), 0)::text`).join(', ')}`
}

const INT4_MIN = -(2n ** 31n)
const INT4_MAX = 2n ** 31n - 1n
const INT8_MIN = -(2n ** 63n)
const INT8_MAX = 2n ** 63n - 1n

/** The lock key for these argument values, or null when out of range (Postgres would reject the call). */
export function advisoryKey(values: bigint[]): string | null {
  if (values.length === 1) {
    const [value = 0n] = values
    return value >= INT8_MIN && value <= INT8_MAX
      ? `8:${value}`
      : null
  }
  return values.every(value => value >= INT4_MIN && value <= INT4_MAX)
    ? `4:${values.join(':')}`
    : null
}

/** Parameter types Postgres infers for the calls: bigint for one key, integer for two (`parseAdvisoryCalls` checked they agree). */
export function parameterTypes(calls: AdvisoryCall[]): number[] {
  return deduceParameterTypes(calls) ?? []
}

function returnsBool(fn: AdvisoryFunction) {
  return fn.operation === 'try' || fn.operation === 'unlock'
}

export function parameterDescription(calls: AdvisoryCall[]) {
  const types = parameterTypes(calls)
  return message(BackendMessageType.ParameterDescription, int16(types.length), ...types.map(type => int32(type)))
}

/** Per column: binary. Empty for text throughout. */
export type ResultFormats = readonly boolean[]

/**
 * The result format of each of `columns` from a Bind's format codes: none (text), one for all, or one per column. A
 * failure as Postgres reports it otherwise.
 */
export function resultFormats(codes: readonly number[], columns: number): ResultFormats | { text: string, code: string } {
  const bad = codes.find(code => code !== 0 && code !== 1)
  if (bad !== undefined)
    return { text: `unsupported format code: ${bad}`, code: INVALID_PARAMETER_VALUE }
  if (codes.length > 1 && codes.length !== columns)
    return { text: `bind message has ${codes.length} result formats but query has ${columns} columns`, code: PROTOCOL_VIOLATION }
  return Array.from({ length: columns }, (_, index) => (codes.length === 1
    ? codes[0]
    : codes[index]) === 1)
}

export function rowDescription(calls: AdvisoryCall[], binary: ResultFormats) {
  return message(
    BackendMessageType.RowDescription,
    int16(calls.length),
    ...calls.flatMap((call, index) => {
      const bool = returnsBool(call.fn)
      return [
        cstr(call.column),
        int32(0),
        int16(0),
        int32(bool ? BOOL_OID : VOID_OID),
        int16(bool ? 1 : 4),
        int32(-1),
        int16(binary[index] === true
          ? 1
          : 0),
      ]
    }),
  )
}

/** One column value: `null` for a NULL key, which these strict functions answer with NULL; void for the lock calls. */
function resultValue(call: AdvisoryCall, result: boolean | null, binary: boolean) {
  if (result === null)
    return int32(-1)
  const value = !returnsBool(call.fn)
    ? Buffer.alloc(0)
    : binary
      ? Buffer.from([
          result ? 1 : 0,
        ])
      : Buffer.from(result ? 't' : 'f')
  return Buffer.concat([
    int32(value.length),
    value,
  ])
}

/** The DataRow of the calls' results, in order, and CommandComplete, as Postgres sends them. */
export function resultRows(calls: AdvisoryCall[], results: Array<boolean | null>, binary: ResultFormats) {
  return Buffer.concat([
    message(BackendMessageType.DataRow, int16(calls.length), ...calls.map((call, index) => resultValue(call, results[index] ?? null, binary[index] === true))),
    commandComplete('SELECT 1'),
  ])
}

/** WARNING Postgres sends when unlocking a lock the session does not hold. */
export function notHeldWarning(mode: Mode) {
  return message(
    BackendMessageType.NoticeResponse,
    cstr('SWARNING'),
    cstr('VWARNING'),
    cstr('C01000'),
    cstr(`Myou don't own a lock of type ${mode === 'shared'
      ? 'ShareLock'
      : 'ExclusiveLock'}`),
    Buffer.from([0]),
  )
}

interface Counts { session: number, xact: number }
interface Holding { exclusive: Counts, shared: Counts }

interface Waiter {
  key: string
  owner: object
  mode: Mode
  level: Level
  granted: () => void
}

function total(counts: Counts) {
  return counts.session + counts.xact
}

/** Like Postgres' lock table: 64 (`max_locks_per_transaction`) × max(maxConnections, 100). */
export const ADVISORY_LOCKS_PER_CONNECTION = 64
const DEFAULT_MAX_ADVISORY_LOCKS = ADVISORY_LOCKS_PER_CONNECTION * 100

/** The advisory locks of one database, held per connection (`owner`). Re-entrant like Postgres. */
export class AdvisoryLocks {
  private readonly locks = new Map<string, Map<object, Holding>>()
  private waiters: Waiter[] = []
  /** Held (key, owner) pairs. */
  private entries = 0
  readonly maxEntries: number

  constructor(options: { maxEntries?: number } = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ADVISORY_LOCKS
  }

  /** Whether `owner` may take `key`: a key it holds already, or room left in the table. */
  hasRoom(key: string, owner: object) {
    return this.entries < this.maxEntries || this.locks.get(key)?.has(owner) === true
  }

  /** Takes the lock if no other owner conflicts. */
  tryAcquire(key: string, owner: object, mode: Mode, level: Level): boolean {
    if (!this.grantable(key, owner, mode))
      return false
    this.holding(key, owner)[mode][level]++
    return true
  }

  /** Waits for the lock; `signal` aborts the wait with `ABORTED`. */
  async acquire(key: string, owner: object, mode: Mode, level: Level, signal: AbortSignal): Promise<void> {
    if (this.tryAcquire(key, owner, mode, level))
      return
    signal.throwIfAborted()
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const waiter: Waiter = {
      key,
      owner,
      mode,
      level,
      granted: resolve,
    }
    this.waiters.push(waiter)
    const abort = () => {
      this.waiters = this.waiters.filter(other => other !== waiter)
      // Later waiters held back only by this one.
      this.wake()
      reject(new SidegresError('ABORTED', 'The advisory lock wait was aborted'))
    }
    signal.addEventListener('abort', abort, { once: true })
    try {
      await promise
    }
    finally {
      signal.removeEventListener('abort', abort)
    }
  }

  /** Releases one hold; false if `owner` holds none of this mode. */
  release(key: string, owner: object, mode: Mode): boolean {
    const holding = this.locks.get(key)?.get(owner)
    if (holding === undefined || holding[mode].session === 0)
      return false
    holding[mode].session--
    this.cleanUp(key, owner)
    this.wake()
    return true
  }

  /** Releases one transaction-level hold, as a savepoint rollback does. */
  releaseXact(key: string, owner: object, mode: Mode) {
    const holding = this.locks.get(key)?.get(owner)
    if (holding === undefined || holding[mode].xact === 0)
      return
    holding[mode].xact--
    this.cleanUp(key, owner)
    this.wake()
  }

  /** Releases every hold of `owner` at `level`, or all of them. */
  releaseAll(owner: object, level?: Level) {
    let released = false
    for (const [key, holders] of this.locks) {
      const holding = holders.get(owner)
      if (holding === undefined)
        continue
      for (const mode of ['exclusive', 'shared'] satisfies Mode[]) {
        for (const each of ['session', 'xact'] satisfies Level[]) {
          if ((level === undefined || level === each) && holding[mode][each] > 0) {
            holding[mode][each] = 0
            released = true
          }
        }
      }
      this.cleanUp(key, owner)
    }
    if (released)
      this.wake()
  }

  /** Other owners that keep `owner` from taking `key` in `mode`: holders, and waiters it would queue behind. */
  blockers(key: string, owner: object, mode: Mode): object[] {
    return this.blockedBy(key, owner, mode, this.waiters.length)
  }

  /** Locks `owner` holds (tests and status). */
  heldBy(owner: object): number {
    let count = 0
    for (const holders of this.locks.values()) {
      const holding = holders.get(owner)
      if (holding !== undefined)
        count += total(holding.exclusive) + total(holding.shared)
    }
    return count
  }

  /**
   * No other owner's hold conflicts, and no other owner waits ahead in a conflicting mode: a stream of shared locks
   * cannot starve a waiting exclusive one. A mode the owner holds already is granted again at once.
   */
  private grantable(key: string, owner: object, mode: Mode) {
    const own = this.locks.get(key)?.get(owner)
    if (own !== undefined && total(own[mode]) > 0)
      return true
    return this.blockedBy(key, owner, mode, this.waiters.length).length === 0
  }

  /**
   * Owners that keep `owner` from `key` in `mode`: conflicting holders, and conflicting waiters among the first `ahead`.
   * Like Postgres, an owner that holds the key already is not queued behind waiters: an upgrade would wait for itself.
   */
  private blockedBy(key: string, owner: object, mode: Mode, ahead: number) {
    const blocking: object[] = []
    const holders = this.locks.get(key)
    for (const [other, holding] of holders ?? []) {
      if (other !== owner && (total(holding.exclusive) > 0 || (mode === 'exclusive' && total(holding.shared) > 0)))
        blocking.push(other)
    }
    if (holders?.has(owner))
      return blocking
    for (const waiter of this.waiters.slice(0, ahead)) {
      if (waiter.key === key && waiter.owner !== owner && (mode === 'exclusive' || waiter.mode === 'exclusive'))
        blocking.push(waiter.owner)
    }
    return blocking
  }

  /**
   * Waiting for `key` would close a cycle of advisory waits back to `owner`. Each owner waits for at most one lock, so
   * the walk follows blocker, the lock it waits for, that lock's blockers.
   */
  wouldDeadlock(key: string, owner: object, mode: Mode): boolean {
    const seen = new Set<object>()
    const pending = this.blockedBy(key, owner, mode, this.waiters.length)
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      if (next === owner)
        return true
      if (seen.has(next))
        continue
      seen.add(next)
      const at = this.waiters.findIndex(waiter => waiter.owner === next)
      const waiting = this.waiters[at]
      if (waiting !== undefined)
        pending.push(...this.blockedBy(waiting.key, next, waiting.mode, at))
    }
    return false
  }

  private holding(key: string, owner: object): Holding {
    let holders = this.locks.get(key)
    if (holders === undefined) {
      holders = new Map()
      this.locks.set(key, holders)
    }
    let holding = holders.get(owner)
    if (holding === undefined) {
      holding = {
        exclusive: { session: 0, xact: 0 },
        shared: { session: 0, xact: 0 },
      }
      holders.set(owner, holding)
      this.entries++
    }
    return holding
  }

  private cleanUp(key: string, owner: object) {
    const holders = this.locks.get(key)
    const holding = holders?.get(owner)
    if (holders === undefined || holding === undefined)
      return
    if (total(holding.exclusive) + total(holding.shared) === 0) {
      holders.delete(owner)
      this.entries--
    }
    if (holders.size === 0)
      this.locks.delete(key)
  }

  /** Grants waiters in arrival order, as far as they are grantable; one still waiting holds back conflicting later ones. */
  private wake() {
    const waiting = this.waiters
    this.waiters = []
    for (const waiter of waiting) {
      if (this.tryAcquire(waiter.key, waiter.owner, waiter.mode, waiter.level))
        waiter.granted()
      else
        this.waiters.push(waiter)
    }
  }
}

/** Parameter values of a Bind (`rest` after the portal and statement names) and its result format codes. */
export function readBind(rest: Buffer): { values: Array<Buffer | null>, formats: number[], resultFormats: number[] } | null {
  let at = 0
  const read16 = () => {
    if (at + 2 > rest.length)
      throw new RangeError('short Bind')
    const value = rest.readInt16BE(at)
    at += 2
    return value
  }
  try {
    const formatCount = read16()
    const formats = Array.from({ length: formatCount }, read16)
    const valueCount = read16()
    const values: Array<Buffer | null> = []
    for (let index = 0; index < valueCount; index++) {
      if (at + 4 > rest.length)
        return null
      const length = rest.readInt32BE(at)
      at += 4
      if (length < 0) {
        values.push(null)
        continue
      }
      if (at + length > rest.length)
        return null
      values.push(rest.subarray(at, at + length))
      at += length
    }
    const resultCount = read16()
    const results = Array.from({ length: resultCount }, read16)
    return {
      values,
      formats: values.map((_, index) => formats.length === 1
        ? formats[0] ?? 0
        : formats[index] ?? 0),
      resultFormats: results,
    }
  }
  catch {
    return null
  }
}

/** A parameter value as an integer: text, or binary int8/int4/int2. Null when not an integer. */
export function readInteger(value: Buffer, format: number): bigint | null {
  if (format === 1) {
    if (value.length === 8)
      return value.readBigInt64BE()
    if (value.length === 4)
      return BigInt(value.readInt32BE())
    if (value.length === 2)
      return BigInt(value.readInt16BE())
    return null
  }
  const text = value.toString('utf8').trim()
  if (!/^[+-]?\d+$/.test(text))
    return null
  const digits = text.replace(/^[+-]?0*/, '')
  // Past int8 whatever the digits: out of range, without converting a huge number.
  if (digits.length > MAX_KEY_DIGITS)
    return BEYOND_INT8
  const magnitude = BigInt(digits === ''
    ? '0'
    : digits)
  return text.startsWith('-')
    ? -magnitude
    : magnitude
}
