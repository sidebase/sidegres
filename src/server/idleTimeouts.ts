import type { SqlLexeme } from './sqlTokens.ts'
import { Buffer } from 'node:buffer'
import { MAX_TIMEOUT_MS, parseDurationMs } from '../database/index.ts'
import { BackendMessageType, commandComplete, cstr, int16, int32, message } from '../protocol/index.ts'
import { sqlLexemes } from './sqlTokens.ts'

/** Timed per connection by the server: PGlite's own timers fire while idle and wedge the engine. */
export const IDLE_TIMEOUT_SETTINGS = ['idle_in_transaction_session_timeout', 'idle_session_timeout'] as const
export type IdleTimeoutSetting = typeof IDLE_TIMEOUT_SETTINGS[number]

export type IdleTimeoutStatement
  = | { kind: 'set', setting: IdleTimeoutSetting, value: string | null }
    | { kind: 'show' | 'reset', setting: IdleTimeoutSetting }

type Lexeme = Exclude<SqlLexeme, { kind: 'end' | 'unreadable' }>

/** Cheap screens before lexing: a statement this module reads has one of these. */
const MAY_NAME_TIMEOUT = /idle_|u&/i
const MAY_CHANGE_TIMEOUT = /idle_|reset|discard|u&/i

/** The lexemes of each statement, empty ones left out; `null` for unreadable SQL. */
function statements(sql: string): Lexeme[][] | null {
  const all: Lexeme[][] = []
  let current: Lexeme[] = []
  for (const lexeme of sqlLexemes(sql)) {
    if (lexeme.kind === 'unreadable')
      return null
    if (lexeme.kind !== 'end') {
      current.push(lexeme)
      continue
    }
    if (current.length > 0)
      all.push(current)
    current = []
  }
  return all
}

/** The lexemes of a single statement (a trailing `;` allowed); `null` for several, none or unreadable SQL. */
function singleStatement(sql: string): Lexeme[] | null {
  const all = statements(sql)
  return all?.length === 1
    ? all[0] ?? null
    : null
}

function isWord(lexeme: Lexeme | undefined, word: string) {
  return lexeme?.kind === 'word' && lexeme.text.toLowerCase() === word
}

function settingName(lexeme: Lexeme | undefined): IdleTimeoutSetting | null {
  if (lexeme === undefined || lexeme.kind === 'punct' || (lexeme.kind === 'value' && lexeme.literal))
    return null
  const name = lexeme.kind === 'word'
    ? lexeme.text.toLowerCase()
    : lexeme.text
  return IDLE_TIMEOUT_SETTINGS.find(setting => setting === name) ?? null
}

/** `SET [SESSION] <name> {= | TO} <value | DEFAULT>`: the value as written, `null` for DEFAULT. */
function setValue(rest: Lexeme[]): string | null | undefined {
  const [first, second, third] = rest
  if (first !== undefined && first.kind === 'value' && first.literal && second === undefined)
    return first.text
  if (isWord(first, 'default') && second === undefined)
    return null
  if (first?.kind === 'word' && second === undefined)
    return first.text
  if (first?.kind === 'punct' && (first.text === '-' || first.text === '+') && second?.kind === 'word' && third === undefined)
    return `${first.text}${second.text}`
  return undefined
}

/**
 * A lone `SET [SESSION]`, `SHOW` or `RESET` of an idle timeout, answered by the server. Anything else (`SET LOCAL`,
 * `set_config`, several statements) is `null` and goes through the settings guard.
 */
export function parseIdleTimeoutStatement(sql: string): IdleTimeoutStatement | null {
  if (!MAY_NAME_TIMEOUT.test(sql))
    return null
  const lexemes = singleStatement(sql)
  return lexemes === null
    ? null
    : idleTimeoutStatement(lexemes)
}

function idleTimeoutStatement(lexemes: Lexeme[]): IdleTimeoutStatement | null {
  const [verb, ...rest] = lexemes
  if (isWord(verb, 'show') || isWord(verb, 'reset')) {
    const setting = settingName(rest[0])
    return setting === null || rest.length !== 1
      ? null
      : {
          kind: isWord(verb, 'show')
            ? 'show'
            : 'reset',
          setting,
        }
  }
  if (!isWord(verb, 'set'))
    return null
  const named = isWord(rest[0], 'session')
    ? rest.slice(1)
    : rest
  const setting = settingName(named[0])
  const assign = named[1]
  if (setting === null || !(isWord(assign, 'to') || (assign?.kind === 'punct' && assign.text === '=')))
    return null
  const value = setValue(named.slice(2))
  return value === undefined
    ? null
    : { kind: 'set', setting, value }
}

export type IdleTimeoutChange = readonly [IdleTimeoutSetting, 'off' | 'default']

/** One non-empty statement (each answered by one CommandComplete): its idle timeout changes, and whether it is `ROLLBACK … TO`. */
export interface IdleTimeoutStatementChanges {
  changes: IdleTimeoutChange[]
  rollbackToSavepoint: boolean
}

/**
 * What each statement of a query that ran through PGlite does to the idle timeouts (the guard lets only these
 * through): `off` for `SET [SESSION] … = 0`, `default` (the startup value) for `= DEFAULT`, `RESET …`, `RESET ALL` and
 * `DISCARD ALL`. Empty when no statement changes one.
 */
export function idleTimeoutChanges(sql: string): IdleTimeoutStatementChanges[] {
  if (!MAY_CHANGE_TIMEOUT.test(sql))
    return []
  const all = (statements(sql) ?? []).map(lexemes => ({
    changes: statementChanges(lexemes),
    rollbackToSavepoint: isWord(lexemes[0], 'rollback') && lexemes.some(lexeme => isWord(lexeme, 'to')),
  }))
  return all.some(statement => statement.changes.length > 0)
    ? all
    : []
}

function statementChanges(lexemes: Lexeme[]): IdleTimeoutChange[] {
  if (lexemes.length === 2 && (isWord(lexemes[0], 'reset') || isWord(lexemes[0], 'discard')) && isWord(lexemes[1], 'all'))
    return IDLE_TIMEOUT_SETTINGS.map(setting => [setting, 'default'])
  const statement = idleTimeoutStatement(lexemes)
  if (statement === null)
    return []
  if (statement.kind !== 'set') {
    return statement.kind === 'reset'
      ? [
          [statement.setting, 'default'],
        ]
      : []
  }
  if (statement.value === null) {
    return [
      [statement.setting, 'default'],
    ]
  }
  const value = readIdleTimeout(statement.setting, statement.value)
  return 'ms' in value && value.ms === 0
    ? [
        [statement.setting, 'off'],
      ]
    : []
}

/** The value in ms, or the error text Postgres gives for it. */
export function readIdleTimeout(setting: IdleTimeoutSetting, value: string): { ms: number } | { error: string } {
  if (/^\s*-\s*\d+\s*$/.test(value))
    return { error: `${value.replace(/\s/g, '')} ms is outside the valid range for parameter "${setting}" (0 .. ${MAX_TIMEOUT_MS})` }
  const ms = parseDurationMs(value.replace(/^\s*\+/, ''))
  if (ms === null)
    return { error: `invalid value for parameter "${setting}": "${value}"` }
  if (ms > MAX_TIMEOUT_MS)
    return { error: `${ms} ms is outside the valid range for parameter "${setting}" (0 .. ${MAX_TIMEOUT_MS})` }
  return { ms }
}

const SHOW_UNITS: ReadonlyArray<readonly [string, number]> = [
  ['d', 86_400_000],
  ['h', 3_600_000],
  ['min', 60_000],
  ['s', 1000],
]

/** Like Postgres's SHOW: the largest unit that divides the value. */
export function formatIdleTimeout(ms: number) {
  if (ms === 0)
    return '0'
  const unit = SHOW_UNITS.find(([, size]) => ms % size === 0)
  return unit === undefined
    ? `${ms}ms`
    : `${ms / unit[1]}${unit[0]}`
}

const TEXT_OID = 25

/** The answer to `SHOW <setting>` without its ReadyForQuery. */
export function showResponse(setting: IdleTimeoutSetting, ms: number) {
  const value = Buffer.from(formatIdleTimeout(ms))
  return Buffer.concat([
    message(BackendMessageType.RowDescription, int16(1), cstr(setting), int32(0), int16(0), int32(TEXT_OID), int16(-1), int32(-1), int16(0)),
    message(BackendMessageType.DataRow, int16(1), int32(value.length), value),
    commandComplete('SHOW'),
  ])
}
