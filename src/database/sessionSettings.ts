import { Buffer } from 'node:buffer'
import { dataRows, readCstr } from '../protocol/index.ts'
import { quoteIdent } from '../sql/identifiers.ts'

/**
 * Session settings of one connection: all connections share one PGlite session, so the settings a connection changed
 * (SET, set_config, SET ROLE, SET SESSION AUTHORIZATION) are saved when another connection takes the database over, and
 * restored when it gets it back.
 */

/** Setting name (lower case) to value, as `current_setting` shows it. */
export type SessionSettings = ReadonlyMap<string, string>

/** Statements starting with these change session state. */
const CHANGING_STARTS = new Set([
  'set',
  'reset',
  'discard',
  'do',
  'call',
  'load',
  // Runs a prepared statement or a cursor's query: unknown what they call.
  'execute',
  'fetch',
  'move',
])

/** Names followed by `(` that are no function call, or a built-in function that changes no setting. */
const NOT_CHANGING_CALLS = new Set([
  // Keywords and type names.
  'all',
  'and',
  'any',
  'array',
  'as',
  'between',
  'by',
  'case',
  'cast',
  'char',
  'character',
  'check',
  'coalesce',
  'decimal',
  'default',
  'distinct',
  'else',
  'exists',
  'extract',
  'filter',
  'float',
  'from',
  'greatest',
  'grouping',
  'having',
  'in',
  'interval',
  'is',
  'join',
  'key',
  'lateral',
  'least',
  'like',
  'not',
  'nullif',
  'numeric',
  'on',
  'or',
  'over',
  'overlay',
  'position',
  'primary',
  'returning',
  'row',
  'select',
  'some',
  'substring',
  'then',
  'time',
  'timestamp',
  'trim',
  'unique',
  'using',
  'values',
  'varchar',
  'bit',
  'varbit',
  'when',
  'where',
  'with',
  'within',
  // Built-in functions.
  'abs',
  'age',
  'array_agg',
  'array_append',
  'array_length',
  'array_position',
  'array_remove',
  'avg',
  'bool_and',
  'bool_or',
  'btrim',
  'cardinality',
  'ceil',
  'ceiling',
  'char_length',
  'clock_timestamp',
  'concat',
  'concat_ws',
  'count',
  'currval',
  'current_setting',
  'date_part',
  'date_trunc',
  'decode',
  'dense_rank',
  'encode',
  'first_value',
  'floor',
  'format',
  'gen_random_uuid',
  'generate_series',
  'json_agg',
  'json_build_object',
  'jsonb_agg',
  'jsonb_array_elements',
  'jsonb_build_object',
  'jsonb_each',
  'jsonb_object_agg',
  'jsonb_set',
  'jsonb_typeof',
  'lag',
  'last_value',
  'lastval',
  'lead',
  'left',
  'length',
  'lower',
  'lpad',
  'ltrim',
  'max',
  'md5',
  'min',
  'mod',
  'nextval',
  'now',
  'octet_length',
  'power',
  'random',
  'rank',
  'regexp_replace',
  'replace',
  'right',
  'round',
  'row_number',
  'rpad',
  'rtrim',
  'setval',
  'split_part',
  'sqrt',
  'starts_with',
  'string_agg',
  'sum',
  'to_char',
  'to_date',
  'to_json',
  'to_jsonb',
  'to_number',
  'to_timestamp',
  'unnest',
  'upper',
  'uuid_generate_v4',
])

/** After these, a name with `(` is a table or object being defined or written to, not a call. */
const DEFINING_BEFORE = new Set([
  'into',
  'table',
  'references',
  'index',
  'function',
  'procedure',
  'type',
  'view',
  'trigger',
  'aggregate',
])

/** A custom setting name (`app.tenant`): Postgres does not list them, so the names seen in statements are checked. */
const CUSTOM_NAME = /^[a-z_][\w$]*(?:\.[a-z_][\w$]*)+$/

/** Names that can go into the snapshot query as a plain literal. */
const SAFE_NAME = /^[a-z_][\w$.]*$/

export interface Token {
  kind: 'word' | 'quoted' | 'string' | 'other'
  text: string
}

const LINE_END = /[\r\n]/g
const WORD = /[a-z_][\w$]*/iy
const DOLLAR_TAG = /\$[a-z_]\w*\$|\$\$/iy

/** SQL tokens without comments; strings keep their content (`'it''s'` → `it's`). */
export function* tokenStream(sql: string): Generator<Token> {
  let at = 0
  while (at < sql.length) {
    const char = sql[at] ?? ''
    const next = sql[at + 1] ?? ''
    if (/\s/.test(char)) {
      at++
    }
    else if (char === '-' && next === '-') {
      LINE_END.lastIndex = at
      at = LINE_END.exec(sql)?.index ?? sql.length
    }
    else if (char === '/' && next === '*') {
      let depth = 1
      at += 2
      while (at < sql.length && depth > 0) {
        if (sql.startsWith('/*', at)) {
          depth++
          at += 2
        }
        else if (sql.startsWith('*/', at)) {
          depth--
          at += 2
        }
        else {
          at++
        }
      }
    }
    else if (char === '\'' || ((char === 'e' || char === 'E') && next === '\'')) {
      const escapes = char !== '\''
      let text = ''
      at += escapes
        ? 2
        : 1
      while (at < sql.length) {
        const current = sql[at] ?? ''
        if (escapes && current === '\\') {
          text += sql[at + 1] ?? ''
          at += 2
        }
        else if (current === '\'' && sql[at + 1] === '\'') {
          text += '\''
          at += 2
        }
        else if (current === '\'') {
          at++
          break
        }
        else {
          text += current
          at++
        }
      }
      yield { kind: 'string', text }
    }
    else if (char === '"') {
      // `""` inside is one quote.
      let end = sql.indexOf('"', at + 1)
      while (end !== -1 && sql[end + 1] === '"')
        end = sql.indexOf('"', end + 2)
      const stop = end === -1
        ? sql.length
        : end + 1
      yield {
        kind: 'quoted',
        text: sql.slice(at + 1, end === -1
          ? sql.length
          : end).replaceAll('""', '"'),
      }
      at = stop
    }
    else if (char === '$' && /[a-z_$]/i.test(next)) {
      DOLLAR_TAG.lastIndex = at
      const tag = DOLLAR_TAG.exec(sql)?.[0]
      if (tag === undefined) {
        yield { kind: 'other', text: char }
        at++
      }
      else {
        const end = sql.indexOf(tag, at + tag.length)
        const stop = end === -1
          ? sql.length
          : end + tag.length
        yield {
          kind: 'string',
          text: sql.slice(at + tag.length, end === -1
            ? sql.length
            : end),
        }
        at = stop
      }
    }
    else if (/[a-z_]/i.test(char)) {
      WORD.lastIndex = at
      const word = WORD.exec(sql)?.[0] ?? char
      yield {
        kind: 'word',
        text: word.toLowerCase(),
      }
      at += word.length
    }
    else {
      yield { kind: 'other', text: char }
      at++
    }
  }
}

export function tokens(sql: string): Token[] {
  return [
    ...tokenStream(sql),
  ]
}

/** The name before `(` at `index`, and the token before it (schema qualifications skipped). */
function callee(list: readonly Token[], index: number) {
  const name = list[index - 1]
  let before = index - 2
  while (list[before]?.text === '.' && (list[before - 1]?.kind === 'word' || list[before - 1]?.kind === 'quoted'))
    before -= 2
  return { name, before: list[before] }
}

/** Names a setting has in SET and RESET besides its own (`SET TIME ZONE`, `SET NAMES`, …). */
const SPECIAL_FORMS: Record<string, { next?: string, names: string[] }> = {
  role: {
    names: ['role'],
  },
  time: {
    next: 'zone',
    names: ['timezone'],
  },
  names: {
    names: ['client_encoding'],
  },
  schema: {
    names: ['search_path'],
  },
  xml: {
    next: 'option',
    names: ['xmloption'],
  },
}

/** Whose settings `SET …` / `RESET …` from `start` changes: their names, or `null` when unsure (RESET ALL, SET TRANSACTION, …). */
function setTargets(list: readonly Token[], start: number): string[] | null {
  let at = start
  // `SET local.x`, `SET "session".x`: the start of a qualified custom name, not a modifier.
  const keyword = (index: number, text: string) => list[index]?.kind === 'word' && list[index]?.text === text && list[index + 1]?.text !== '.'
  if (keyword(at, 'session') && keyword(at + 1, 'authorization'))
    return ['session_authorization', 'role']
  // Ends with the transaction, which ends before another connection gets the session.
  if (keyword(at, 'local'))
    return []
  if (keyword(at, 'session'))
    at++
  const first = list[at]
  const special = first?.kind === 'word'
    ? SPECIAL_FORMS[first.text]
    : undefined
  // `SET role.x`: a custom setting, not the special form.
  if (special !== undefined && list[at + 1]?.text !== '.' && (special.next === undefined || list[at + 1]?.text === special.next))
    return special.names
  let name = ''
  while (list[at]?.kind === 'word' || list[at]?.kind === 'quoted') {
    name += (list[at]?.text ?? '').toLowerCase()
    if (list[at + 1]?.text !== '.')
      break
    name += '.'
    at += 2
  }
  return name === '' || name === 'all' || name === 'transaction' || name === 'constraints' || name === 'characteristics'
    ? null
    : [name]
}

/** `set_config(…, true)` at the `(` at `open`: the last argument is the literal `true` (transaction-local). */
function isLocalCall(list: readonly Token[], open: number) {
  let depth = 0
  for (let at = open; at < list.length; at++) {
    const text = list[at]?.text
    if (text === '(') {
      depth++
    }
    else if (text === ')') {
      depth--
      if (depth === 0)
        return list[at - 1]?.kind === 'word' && list[at - 1]?.text === 'true' && list[at - 2]?.text === ','
    }
  }
  return false
}

export interface SessionEffects {
  /** The SQL may change session settings (when unsure, it may). */
  changes: boolean
  /** The settings it changes; `null`: unknown which (a function, DO, RESET ALL, …). */
  names: string[] | null
  /**
   * The settings it names, also when others are unknown (`SET app.x = 1; SELECT f()`). `null`: not scanned, so it may set
   * custom settings no snapshot lists; the session needs a full reset before another owner uses it.
   */
  known: string[] | null
}

/** Longer SQL is not scanned: its token list would take far more heap than the SQL itself. */
export const MAX_SCANNED_SQL = 1024 * 1024

/**
 * Which session settings `sql` may change: SET, RESET, set_config, or (unknown which) DISCARD, DO, CALL, or a call of a
 * function that is not a known built-in. SQL over `MAX_SCANNED_SQL` may change any.
 */
export function sessionEffects(sql: string, maxScanned = MAX_SCANNED_SQL): SessionEffects {
  if (sql.length > maxScanned)
    return { changes: true, names: null, known: null }
  const list = tokens(sql)
  let changes = false
  // Collected without copying: a message of many SETs stays linear.
  const named: string[] = []
  let unknown = false
  // A setting name the scan cannot read for sure: it may be a custom one no snapshot lists (fail closed).
  let unsure = false
  function touch(targets: string[] | null) {
    if (targets?.length === 0)
      return
    changes = true
    if (targets === null) {
      unknown = true
      return
    }
    for (const target of targets) {
      named.push(target)
      if (target.includes('.') && !isCustomSetting(target))
        unsure = true
    }
  }
  let statementStart = true
  let createIndex = false
  let head: string[] = []
  list.forEach((token, index) => {
    if (token.text === ';') {
      statementStart = true
      head = []
      createIndex = false
      return
    }
    if (head.length < 3) {
      head.push(token.text)
      createIndex = head[0] === 'create' && (head[1] === 'index' || (head[1] === 'unique' && head[2] === 'index'))
    }
    if (statementStart && token.kind === 'word' && CHANGING_STARTS.has(token.text)) {
      touch(token.text === 'set' || token.text === 'reset'
        ? setTargets(list, index + 1)
        : null)
    }
    statementStart = false
    if (token.text !== '(')
      return
    const { name, before } = callee(list, index)
    if (name === undefined || (name.kind !== 'word' && name.kind !== 'quoted'))
      return
    const callName = name.text.toLowerCase()
    if (callName === 'set_config') {
      const first = list[index + 1]
      if (isLocalCall(list, index))
        return
      if (first?.kind === 'string' && SAFE_NAME.test(first.text.toLowerCase())) {
        touch([
          first.text.toLowerCase(),
        ])
      }
      else {
        unsure = true
        touch(null)
      }
      return
    }
    // `myschema.now()` can be anything: only unqualified or pg_catalog names are known built-ins.
    const qualifier = list[index - 2]?.text === '.'
      ? list[index - 3]
      : undefined
    const builtin = qualifier === undefined || (qualifier.kind === 'word' && qualifier.text === 'pg_catalog')
    if (name.kind === 'word' && builtin && NOT_CHANGING_CALLS.has(callName))
      return
    if (before?.kind === 'word' && DEFINING_BEFORE.has(before.text))
      return
    // `CREATE INDEX i ON t (id)`; a join's `ON f(x)` is a call.
    if (createIndex && before?.kind === 'word' && before.text === 'on')
      return
    touch(null)
  })
  return {
    changes,
    names: unknown
      ? null
      : named,
    known: unsure
      ? null
      : named,
  }
}

/** A custom setting (`app.tenant`): Postgres does not list them, so their names are collected from statements. */
export function isCustomSetting(name: string) {
  return CUSTOM_NAME.test(name)
}

const PARSE = 'P'.charCodeAt(0)
const QUERY = 'Q'.charCodeAt(0)
const BIND = 'B'.charCodeAt(0)
const HEADER = 5
const CLOSE = 'C'.charCodeAt(0)
const TARGET_STATEMENT = 'S'.charCodeAt(0)

/** The statement a `Close` message closes; `null` for other messages and portals. */
export function closedStatement(message: Uint8Array): string | null {
  const buf = Buffer.from(message.buffer, message.byteOffset, message.byteLength)
  if (buf.length <= HEADER + 1 || buf[0] !== CLOSE || buf[HEADER] !== TARGET_STATEMENT)
    return null
  return readCstr(buf, HEADER + 1).value
}

/** What a frontend message runs: the SQL of Query and Parse (with the statement name), the statement of Bind. */
export function messageStatement(message: Uint8Array): { sql: string, statement?: string } | { bind: string } | null {
  const buf = Buffer.from(message.buffer, message.byteOffset, message.byteLength)
  if (buf.length <= HEADER)
    return null
  if (buf[0] === QUERY)
    return { sql: readCstr(buf, HEADER).value }
  if (buf[0] === PARSE) {
    const name = readCstr(buf, HEADER)
    return { statement: name.value, sql: readCstr(buf, name.next).value }
  }
  if (buf[0] === BIND) {
    const portal = readCstr(buf, HEADER)
    return { bind: readCstr(buf, portal.next).value }
  }
  return null
}

function hex(text: string) {
  return Buffer.from(text, 'utf8').toString('hex')
}

/** A text literal that survives any client_encoding and standard_conforming_strings. */
function textLiteral(text: string) {
  return `pg_catalog.convert_from(pg_catalog.decode('${hex(text)}', 'hex'), 'UTF8')`
}

/**
 * Current values (hex, so client_encoding never matters) of `names`. `all`: also of every setting changed in this
 * session, role and session authorization (scanning pg_settings costs about 2 ms).
 */
export function snapshotSql(names: Iterable<string>, all: boolean) {
  const extra = [
    ...new Set([
      ...all
        ? ['role', 'session_authorization']
        : [],
      ...names,
    ]),
  ]
    .filter(name => SAFE_NAME.test(name))
    .map(name => `('${name}')`)
  const listed = extra.length === 0
    ? []
    : [`SELECT column1 FROM (VALUES ${extra.join(', ')}) AS v`]
  const sources = [
    ...all
      ? [`SELECT pg_catalog.lower(name) FROM pg_catalog.pg_settings WHERE source = 'session'`]
      : [],
    ...listed,
  ]
  if (sources.length === 0)
    return null
  return `SELECT pg_catalog.encode(pg_catalog.convert_to(n, 'UTF8'), 'hex'), pg_catalog.encode(pg_catalog.convert_to(pg_catalog.current_setting(n, true), 'UTF8'), 'hex') FROM (${sources.join(' UNION ')}) AS s(n)`
}

/** Name/value rows of a `snapshotSql` response (also when later statements failed); `null` values (unknown custom names) are left out. */
export function readSnapshot(response: Uint8Array): Map<string, string> {
  const rows = new Map<string, string>()
  for (const values of dataRows(response) ?? []) {
    const [name, value] = values.map(raw => raw === null
      ? null
      : Buffer.from(raw.toString('latin1'), 'hex').toString('utf8'))
    if (values.length === 2 && name !== null && name !== undefined && value !== null && value !== undefined)
      rows.set(name, value)
  }
  return rows
}

/**
 * An empty session authorization is Postgres's default (after `DISCARD ALL` or `RESET SESSION AUTHORIZATION`): the
 * session user, as in a fresh session. It cannot be set back.
 */
function isBaseline(name: string, value: string, baseline: ReadonlyMap<string, string>) {
  return value === (baseline.get(name) ?? '') || (name === 'session_authorization' && value === '')
}

/** Whether two values of a setting mean the same session state. */
export function sameSetting(name: string, a: string, b: string, baseline: ReadonlyMap<string, string>) {
  return a === b || (isBaseline(name, a, baseline) && isBaseline(name, b, baseline))
}

/** The settings of `current` that differ from `baseline` (a custom setting missing there is empty); `null` for none. */
export function changedSettings(current: ReadonlyMap<string, string>, baseline: ReadonlyMap<string, string>): SessionSettings | null {
  const changed = new Map<string, string>()
  for (const [name, value] of current) {
    if (!isBaseline(name, value, baseline))
      changed.set(name, value)
  }
  for (const [name, value] of baseline) {
    if (!current.has(name) && value !== '')
      changed.set(name, '')
  }
  return changed.size === 0
    ? null
    : changed
}

/**
 * The settings after a snapshot of only `snapshot`'s names: earlier ones stay, a name read again counts when it differs
 * from `baseline` (a name not in there counts whenever set).
 */
export function mergeSettings(previous: SessionSettings | null, snapshot: ReadonlyMap<string, string>, names: Iterable<string>, baseline: ReadonlyMap<string, string>): SessionSettings | null {
  const merged = new Map(previous ?? [])
  for (const name of names) {
    const value = snapshot.get(name) ?? ''
    if (isBaseline(name, value, baseline))
      merged.delete(name)
    else
      merged.set(name, value)
  }
  return merged.size === 0
    ? null
    : merged
}

const IDENTITY = new Set(['session_authorization', 'role'])

/** What a lone statement resets to Postgres's defaults: everything, all but the identity, only the identity, or one setting. */
export type DefaultsReset = 'all' | 'settings' | 'identity' | { setting: string }

const DEFAULTS_RESETS: ReadonlyMap<string, DefaultsReset> = new Map([
  ['discard all', 'all'],
  ['reset all', 'settings'],
  ['reset session authorization', 'identity'],
  ['set session authorization default', 'identity'],
])

/** Words after RESET or SET that are not a setting name. */
const NOT_SETTING = new Set([
  'all',
  'session',
  'local',
  'role',
  'time',
  'transaction',
  'constraints',
  'names',
  'schema',
])

/** A lone reset statement is short. */
const MAX_RESET_SQL = 4096

/**
 * `DISCARD ALL`, `RESET ALL`, `RESET SESSION AUTHORIZATION`, `SET SESSION AUTHORIZATION DEFAULT`, `RESET name` or
 * `SET name TO DEFAULT` as the only statement.
 */
export function defaultsReset(sql: string): DefaultsReset | null {
  if (sql.length > MAX_RESET_SQL)
    return null
  const list = tokens(sql)
  while (list.at(-1)?.text === ';')
    list.pop()
  if (list.some(token => token.kind !== 'word' && token.text !== '='))
    return null
  const words = list.map(token => token.text)
  const fixed = DEFAULTS_RESETS.get(words.join(' '))
  if (fixed !== undefined)
    return fixed
  const [verb, name = '', ...rest] = words
  if (NOT_SETTING.has(name))
    return null
  const reset = (verb === 'reset' && rest.length === 0)
    || (verb === 'set' && rest.length === 2 && (rest[0] === 'to' || rest[0] === '=') && rest[1] === 'default')
  return reset && name !== ''
    ? { setting: name }
    : null
}

function covers(reset: DefaultsReset, name: string) {
  if (typeof reset === 'object')
    return name === reset.setting
  return reset === 'all' || IDENTITY.has(name) === (reset === 'identity')
}

/**
 * Postgres's defaults differ from a fresh session (session authorization, `search_path`): the statements that set
 * the fresh session's values that `reset` covers.
 */
export function freshStatements(reset: DefaultsReset, baseline: ReadonlyMap<string, string>) {
  return restoreStatements(new Map([...baseline].filter(([name]) => covers(reset, name))))
}

/** `freshStatements` as `SET` statements: unlike a `SELECT`, they take no snapshot in the client's transaction. */
export function freshSetStatements(reset: DefaultsReset, baseline: ReadonlyMap<string, string>): Array<{ name: string, sql: string }> {
  return freshStatements(reset, baseline).map(({ name }) => snapshotFreeSet(name, baseline.get(name) ?? ''))
}

/** Settings whose `SET` quotes each list element as a name. */
const QUOTED_LISTS = new Set([
  'search_path',
  'temp_tablespaces',
  'session_preload_libraries',
  'local_preload_libraries',
])

/** A string constant whatever `standard_conforming_strings` says. */
function escapedLiteral(text: string) {
  return `E'${text.replaceAll('\\', '\\\\').replaceAll(`'`, `''`)}'`
}

/** The elements of a list setting as Postgres shows it (`"$user", public`); `null` when empty or unreadable. */
export function listElements(value: string): string[] | null {
  const elements: string[] = []
  let at = 0
  for (;;) {
    while (value[at] === ' ')
      at++
    if (value[at] === '"') {
      let element = ''
      at++
      for (;;) {
        const quote = value.indexOf('"', at)
        if (quote < 0)
          return null
        element += value.slice(at, quote)
        at = quote + 1
        if (value[at] !== '"')
          break
        element += '"'
        at++
      }
      elements.push(element)
    }
    else {
      const comma = value.indexOf(',', at)
      const element = value.slice(at, comma < 0
        ? undefined
        : comma).trim()
      if (element === '' || element.includes('"'))
        return null
      elements.push(element)
      at = comma < 0
        ? value.length
        : comma
    }
    while (value[at] === ' ')
      at++
    if (at >= value.length)
      return elements
    if (value[at] !== ',')
      return null
    at++
  }
}

function snapshotFreeSet(name: string, value: string) {
  if (!QUOTED_LISTS.has(name))
    return { name, sql: `SET ${quoteName(name)} TO ${escapedLiteral(value)}` }
  const elements = listElements(value)
  return elements === null
    ? setStatement(name, value)
    : { name, sql: `SET ${quoteName(name)} TO ${elements.map(escapedLiteral).join(', ')}` }
}

/** The owner's saved settings and the names to read once the fresh values of `reset` are back. */
export function afterFreshReset(reset: DefaultsReset, settings: SessionSettings | null, touched: Set<string> | null, startup: SessionSettings | null = null): { settings: SessionSettings | null, touched: Set<string> | null } {
  // The startup packet's values are what a reset goes back to.
  const restored = [
    ...startup ?? [],
  ].filter(([name]) => covers(reset, name))
  if (reset === 'all') {
    return {
      settings: restored.length === 0
        ? null
        : new Map(restored),
      touched: new Set(),
    }
  }
  const kept = new Map([
    ...[
      ...settings ?? [],
    ].filter(([name]) => !covers(reset, name)),
    ...restored,
  ])
  return {
    settings: kept.size === 0
      ? null
      : kept,
    touched: touched === null
      ? reset === 'settings'
        ? new Set(IDENTITY)
        : null
      : new Set([...touched].filter(name => !covers(reset, name))),
  }
}

/** Stands for a value not read yet: never a real one (settings cannot contain NUL). */
export const UNREAD = '\u0000'

/**
 * Other settings first (some need the superuser: `session_replication_role`), then session authorization (it resets
 * the role), then the role, client_encoding last.
 */
function restoreOrder(name: string) {
  if (name === 'session_authorization')
    return 1
  if (name === 'role')
    return 2
  return name === 'client_encoding'
    ? 3
    : 0
}

function setStatement(name: string, value: string) {
  return { name, sql: `SELECT pg_catalog.set_config(${textLiteral(name)}, ${textLiteral(value)}, false)` }
}

function quoteName(name: string) {
  return name.split('.').map(quoteIdent).join('.')
}

/** One statement per setting, in restore order. */
export function restoreStatements(settings: SessionSettings): Array<{ name: string, sql: string }> {
  return [...settings]
    .sort(([a], [b]) => restoreOrder(a) - restoreOrder(b))
    .map(([name, value]) => setStatement(name, value))
}

/**
 * From a session holding `current` to one holding `target` (both relative to a fresh session): settings only in
 * `current` go back (to `baseline`, else RESET), differing ones are set. Settings change with the baseline identity:
 * `current`'s session authorization and role go back first, `target`'s are set after the other settings, client_encoding last.
 */
export function switchStatements(current: SessionSettings | null, target: SessionSettings | null, baseline: ReadonlyMap<string, string>): Array<{ name: string, sql: string }> {
  const back = (name: string) => {
    const value = baseline.get(name)
    return value === undefined
      ? { name, sql: `RESET ${quoteName(name)}` }
      : setStatement(name, value)
  }
  const others: Array<{ name: string, sql: string }> = []
  for (const name of current?.keys() ?? []) {
    if (!IDENTITY.has(name) && target?.has(name) !== true)
      others.push(back(name))
  }
  for (const [name, value] of target ?? []) {
    if (!IDENTITY.has(name) && current?.get(name) !== value)
      others.push(setStatement(name, value))
  }
  const identity = (settings: SessionSettings | null) => [...IDENTITY].map(name => settings?.get(name) ?? null)
  const identityChanges = identity(current).some((value, index) => value !== identity(target)[index])
  const elevated = identity(current).some(value => value !== null)
  const encoding = others.filter(statement => statement.name === 'client_encoding')
  const settings = others.filter(statement => statement.name !== 'client_encoding')
  const resets = elevated && (identityChanges || settings.length > 0)
  return [
    ...(resets
      ? [...IDENTITY].filter(name => current?.has(name) === true).map(back)
      : []),
    ...settings,
    ...(resets || identityChanges
      ? [...IDENTITY].flatMap((name) => {
          const value = target?.get(name)
          return value === undefined
            ? []
            : [
                setStatement(name, value),
              ]
        })
      : []),
    ...encoding,
  ]
}
