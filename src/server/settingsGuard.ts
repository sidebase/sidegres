import type { SqlLexeme } from './sqlTokens.ts'
import { sqlLexemes } from './sqlTokens.ts'

/** PGlite exits converting non-ASCII text to other client encodings. SQL_ASCII does no conversion. */
const SUPPORTED_ENCODINGS = new Set(['utf8', 'unicode', 'sqlascii'])

const STATEMENT_LOG = 'PGlite copies statements into its log, and a huge one exhausts the server\'s memory'
const OFF = /^\s*(?:off|false|no|0)\s*$/i
const MINUS_ONE = /^\s*-1\s*$/
/** Settings fixed at engine start (see `createPGlite`) or at their default; the reason is part of the error. */
const LOCKED_SETTINGS: Record<string, string> = {
  max_stack_depth: 'deeper recursion overflows the PGlite engine before Postgres notices',
  temp_file_limit: 'a running query cannot be cancelled, and unlimited temporary files fill memory or the disk',
  // PGlite runs timers only between statements: these fire while idle and wedge the engine for every client.
  // The server times these per connection, for a lone `SET [SESSION]` (`idleTimeouts.ts`); PGlite must never see them.
  idle_in_transaction_session_timeout: 'set it in a statement of its own (SET idle_in_transaction_session_timeout = …): PGlite\'s own timer wedges the engine',
  idle_session_timeout: 'set it in a statement of its own (SET idle_session_timeout = …): PGlite\'s own timer wedges the engine',
  transaction_timeout: 'its timer wedges the PGlite engine',
  log_min_error_statement: STATEMENT_LOG,
  log_statement: STATEMENT_LOG,
  log_min_duration_statement: STATEMENT_LOG,
  log_min_duration_sample: STATEMENT_LOG,
  log_transaction_sample_rate: STATEMENT_LOG,
  debug_print_parse: STATEMENT_LOG,
  debug_print_rewritten: STATEMENT_LOG,
  debug_print_plan: STATEMENT_LOG,
}
const PG_SETTINGS_VIEW_ERROR = 'a view over pg_settings is not supported: updating it would change settings that keep the PGlite engine alive'
/** Longest pg_dump-shaped `set_config(name, …)` query read; anything longer is refused. */
const SETTINGS_QUERY_MAX_LEXEMES = 64
/** A setting name as written in a plain literal; anything else may hide escapes. */
const SETTING_NAME = /^[a-z_][\w.]*$/i
const GUARDED_NAMES = [
  'client_encoding',
  ...Object.keys(LOCKED_SETTINGS),
]
/** For SQL the tokenizer cannot read: something shaped like a change of a guarded setting. */
const LOOSE_CHANGE = new RegExp(
  `^\\s*(?:set|alter|create)\\b[\\s\\S]+\\b(?:names|${GUARDED_NAMES.join('|')})\\b|\\bset_config\\s*\\(|\\bupdate\\s+(?:only\\s+)?(?:"?pg_catalog"?\\s*\\.\\s*)?"?pg_settings\\b|^\\s*create\\s+(?:or\\s+replace\\s+)?(?:temp(?:orary)?\\s+)?(?:recursive\\s+)?view\\b[\\s\\S]+\\bpg_settings\\b`,
  'i',
)

/** An encoding name as Postgres compares it: case and punctuation ignored (`UTF-8` is `utf8`). */
export function cleanEncoding(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '')
}

export function isSupportedClientEncoding(name: string) {
  return SUPPORTED_ENCODINGS.has(cleanEncoding(name))
}

type Lexeme = Exclude<SqlLexeme, { kind: 'end' | 'unreadable' }>

function isWord(lexeme: Lexeme | null, ...words: string[]) {
  return lexeme?.kind === 'word' && words.includes(lexeme.text.toLowerCase())
}

/** A word or a quoted identifier (or literal): `"set_config"` names the same function. */
function isName(lexeme: Lexeme | null, name: string) {
  return lexeme !== null && lexeme.kind !== 'punct' && lexeme.text.toLowerCase() === name
}

/** The lexeme as a guarded setting name (a word or a quoted identifier); `SET NAMES` is the client encoding. */
function guardedName(lexeme: Lexeme, allowNames: boolean): string | null {
  if (lexeme.kind === 'punct')
    return null
  const name = lexeme.text.toLowerCase()
  if (allowNames && name === 'names' && lexeme.kind === 'word')
    return 'client_encoding'
  return GUARDED_NAMES.includes(name)
    ? name
    : null
}

/**
 * Reads the value after a setting name, one lexeme at a time: only `=`, `,` and `TO` may come first, and a sign belongs
 * to the value. `undefined`: needs more; `null`: no value.
 */
class ValueReader {
  readonly setting: string
  private sign = ''

  constructor(setting: string) {
    this.setting = setting
  }

  next(lexeme: Lexeme): string | null | undefined {
    if (this.sign !== '')
      return `${this.sign}${lexeme.text}`
    if (lexeme.kind === 'punct' && (lexeme.text === '=' || lexeme.text === ','))
      return undefined
    if (isWord(lexeme, 'to'))
      return undefined
    if (lexeme.kind === 'punct' && (lexeme.text === '-' || lexeme.text === '+')) {
      this.sign = lexeme.text
      return undefined
    }
    return lexeme.kind === 'punct'
      ? null
      : lexeme.text
  }
}

/**
 * One statement, a lexeme at a time; keeps only what the checks need. Only real changes count, not mentions:
 * `SET [SESSION|LOCAL] name`, `CREATE|ALTER … SET name`, `set_config('name', …)` and `UPDATE pg_settings`.
 */
class StatementCheck {
  private index = 0
  private first = ''
  /** SET: where the name is expected (after SESSION and LOCAL). */
  private setName = 1
  private previous: Lexeme | null = null
  private beforePrevious: Lexeme | null = null
  private value: ValueReader | null = null
  /** Refused unless the value that keeps the setting locked was the whole argument: `,`, `)` or the end follows. */
  private unlessWhole: string | null = null
  /** Reading an `UPDATE [ONLY] [schema.]target`: right after UPDATE, after a name, or after its dot. */
  private updateTarget: 'none' | 'start' | 'name' | 'dot' = 'none'
  /** After `SELECT set_config(name`: the rest of the statement, allowed only in pg_dump's shape (`settingsQueryRefusal`). */
  private settingsQuery: Lexeme[] | null = null
  private creatingView = false
  private targetName: Lexeme | null = null

  /** A refusal, or null. */
  next(lexeme: Lexeme): string | null {
    if (this.settingsQuery !== null) {
      this.settingsQuery.push(lexeme)
      if (this.settingsQuery.length > SETTINGS_QUERY_MAX_LEXEMES)
        return refusal('set_config', 'name')
    }
    const refused = this.read(lexeme)
    this.beforePrevious = this.previous
    this.previous = lexeme
    this.index++
    return refused
  }

  private read(lexeme: Lexeme): string | null {
    if (this.unlessWhole !== null) {
      const refused = this.unlessWhole
      this.unlessWhole = null
      // `'0' || '5000'`, `'0'::text || '1s'`: an expression, not the value.
      if (!(lexeme.kind === 'punct' && (lexeme.text === ',' || lexeme.text === ')')))
        return refused
    }
    if (this.value !== null) {
      const value = this.value.next(lexeme)
      if (value !== undefined) {
        const { setting } = this.value
        const refused = refusal(setting, value)
        this.value = null
        if (refused !== null && value !== null && keepsLocked(setting, value))
          this.unlessWhole = refused
        else if (refused !== null)
          return refused
      }
    }
    if (this.index === 0) {
      this.first = lexeme.kind === 'word'
        ? lexeme.text.toLowerCase()
        : ''
    }
    if (this.first === 'set' && this.index === this.setName) {
      if (isWord(lexeme, 'session', 'local'))
        this.setName++
      else
        this.expectValue(guardedName(lexeme, true))
    }
    if ((this.first === 'alter' || this.first === 'create') && this.index >= 2 && isWord(this.previous, 'set'))
      this.expectValue(guardedName(lexeme, false))
    // set_config('name', value, is_local): a name that is not a literal could be anything.
    if (isName(this.beforePrevious, 'set_config') && this.previous?.kind === 'punct' && this.previous.text === '(') {
      if (this.first === 'select' && this.index === 3 && isWord(lexeme, 'name')) {
        this.settingsQuery = []
        return null
      }
      // Only a plain string literal: `"name"` is a column, and `E'…'` keeps escapes the lexer does not decode.
      if (lexeme.kind !== 'value' || !lexeme.literal || lexeme.text.startsWith('$') || lexeme.text.includes('\\'))
        return refusal('set_config', lexeme.text)
      this.expectValue(guardedName(lexeme, false))
    }
    // `CREATE [OR REPLACE] [TEMP] [RECURSIVE] VIEW`: a view over pg_settings is updatable like pg_settings itself.
    // A materialized view is a snapshot and cannot be updated.
    this.creatingView ||= this.first === 'create' && this.index <= 5 && isWord(lexeme, 'view') && !isWord(this.previous, 'materialized')
    if (this.creatingView && !(lexeme.kind === 'value' && lexeme.literal) && isName(lexeme, 'pg_settings'))
      return PG_SETTINGS_VIEW_ERROR
    return this.readUpdateTarget(lexeme)
  }

  /**
   * `UPDATE [ONLY] [pg_catalog.]pg_settings`, also inside WITH. Reading it in a subquery or FROM is fine, and so is a
   * literal `'pg_settings'`.
   */
  private readUpdateTarget(lexeme: Lexeme): string | null {
    const name = lexeme.kind === 'word' || (lexeme.kind === 'value' && !lexeme.literal)
    const state = this.updateTarget
    this.updateTarget = 'none'
    if (state === 'start' && isWord(lexeme, 'only')) {
      this.updateTarget = 'start'
    }
    else if ((state === 'start' || state === 'dot') && name) {
      this.targetName = lexeme
      this.updateTarget = 'name'
    }
    else if (state === 'name' && lexeme.kind === 'punct' && lexeme.text === '.') {
      this.updateTarget = 'dot'
    }
    else if (state === 'name' && isName(this.targetName, 'pg_settings')) {
      return refusal('pg_settings', 'pg_settings')
    }
    if (this.updateTarget === 'none' && isWord(lexeme, 'update'))
      this.updateTarget = 'start'
    return null
  }

  /** The statement ended: `UPDATE pg_settings` with nothing after it still names the target. */
  finish(): string | null {
    if (this.updateTarget === 'name' && isName(this.targetName, 'pg_settings'))
      return refusal('pg_settings', 'pg_settings')
    return this.settingsQuery === null
      ? null
      : settingsQueryRefusal(this.settingsQuery)
  }

  private expectValue(setting: string | null) {
    if (setting !== null)
      this.value = new ValueReader(setting)
  }
}

/**
 * What pg_dump 18 sends: `SELECT set_config(name, 'view, foreign-table', false) FROM pg_settings WHERE name =
 * 'restrict_nonsystem_relation_kind'`. `rest` follows `name`: literal arguments, then `FROM [pg_catalog.]pg_settings
 * WHERE name = '<literal>'` or `IN ('<literal>', …)`. Allowed only if none of the literals is a guarded setting.
 */
function settingsQueryRefusal(rest: readonly Lexeme[]): string | null {
  const refused = refusal('set_config', 'name')
  let at = 0
  const peek = () => rest[at]
  const punct = (text: string) => peek()?.kind === 'punct' && peek()?.text === text && ++at > 0
  const word = (text: string) => isWord(peek() ?? null, text) && ++at > 0
  const literal = () => {
    const lexeme = peek()
    if (lexeme?.kind !== 'value' || !lexeme.literal)
      return null
    at++
    return lexeme.text
  }
  // The value and is_local: literals or true/false.
  while (punct(',')) {
    if (literal() === null && !word('true') && !word('false'))
      return refused
  }
  if (!punct(')') || !word('from'))
    return refused
  if (word('pg_catalog') && !punct('.'))
    return refused
  if (!word('pg_settings') || !word('where') || !word('name'))
    return refused
  const names: string[] = []
  if (punct('=')) {
    names.push(literal() ?? '')
  }
  else if (word('in') && punct('(')) {
    do names.push(literal() ?? '')
    while (punct(','))
    if (!punct(')'))
      return refused
  }
  if (at !== rest.length || names.some(name => !SETTING_NAME.test(name) || GUARDED_NAMES.includes(name.toLowerCase())))
    return refused
  return null
}

const TIMEOUTS = new Set(['idle_in_transaction_session_timeout', 'idle_session_timeout', 'transaction_timeout'])
/** 0 in any unit: the timeout stays off, as pg_dump sets it. */
const ZERO = /^\s*[+-]?0+(?:\.0*)?\s*(?:(?:us|ms|[shd]|min)\s*)?$/i
/** The values locked (`MAX_STACK_DEPTH`, statement logging off), in the spellings Postgres accepts. */
const LOCKED_VALUES: Record<string, RegExp> = {
  max_stack_depth: /^\s*200\s*kb\s*$/i,
  log_min_error_statement: /^\s*panic\s*$/i,
  log_statement: /^\s*none\s*$/i,
  log_min_duration_statement: MINUS_ONE,
  log_min_duration_sample: MINUS_ONE,
  log_transaction_sample_rate: /^\s*0+(?:\.0*)?\s*$/,
  debug_print_parse: OFF,
  debug_print_rewritten: OFF,
  debug_print_plan: OFF,
}

/** A value that keeps the setting as locked: 0 for the timeouts, the locked stack depth and statement log level. */
function keepsLocked(setting: string, value: string) {
  return (TIMEOUTS.has(setting) && ZERO.test(value)) || (LOCKED_VALUES[setting]?.test(value) ?? false)
}

function refusal(setting: string, value: string | null): string | null {
  if (value === null || value.toLowerCase() === 'default')
    return null
  if (setting === 'set_config')
    return `set_config with a setting name that is not a literal (${value}) is not supported: it could change a protected setting`
  if (setting === 'pg_settings')
    return 'pg_settings cannot be updated: it holds settings that keep the PGlite engine alive'
  if (setting === 'client_encoding') {
    return isSupportedClientEncoding(value)
      ? null
      : `client_encoding "${value}" is not supported: the server only speaks UTF8 (and SQL_ASCII)`
  }
  return `${setting} cannot be changed: ${LOCKED_SETTINGS[setting] ?? ''}`
}

/**
 * Why `sql` may not run, if it changes a setting that keeps PGlite alive: a client encoding other than UTF8 (or
 * SQL_ASCII), or a locked setting. Only real changes count: `SET [SESSION|LOCAL]`, `SET NAMES`, `CREATE|ALTER … SET`,
 * `ALTER SYSTEM/DATABASE/ROLE/USER … SET`, `set_config(…)` and `UPDATE pg_settings`; reading or naming a setting is fine.
 * Fails closed: a value that is not a plain name (a parameter, a function call), or unreadable SQL shaped like a change.
 */
export function findRefusedSetting(sql: string): string | null {
  let check = new StatementCheck()
  for (const lexeme of sqlLexemes(sql)) {
    if (lexeme.kind === 'unreadable') {
      return LOOSE_CHANGE.test(sql)
        ? 'the statement may change a protected setting, and the server cannot read it for sure'
        : null
    }
    const refused = lexeme.kind === 'end'
      ? check.finish()
      : check.next(lexeme)
    if (refused !== null)
      return refused
    if (lexeme.kind === 'end')
      check = new StatementCheck()
  }
  return check.finish()
}
