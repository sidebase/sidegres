import type { SqlLexeme } from './sqlTokens.ts'
import { readName, scanStatements } from './codeBodies.ts'
import { isSupportedClientEncoding } from './settingsGuard.ts'
import { decodeEscapes, decodeUnicodeEscapes } from './sqlEscapes.ts'
import { sqlLexemes } from './sqlTokens.ts'

export type UnsupportedCopy = 'stdin' | 'program'

const STDIN = /\bfrom\s+std(?:in|out)\b/i
const PROGRAM = /\b(?:from|to)\s+program\b/i
const COPY_WORD = /\bcopy\b/i
const TARGET = /\b(?:from\s+std(?:in|out)|(?:from|to)\s+program)\b/gi

/**
 * For SQL the tokenizer cannot read for sure: a `copy` word with such a target anywhere after it. Linear: the first
 * `copy` and one search after it, where `/copy[\s\S]+target/` backtracks once per `copy`.
 */
function looseCopy(sql: string) {
  const copy = COPY_WORD.exec(sql)
  if (copy === null)
    return false
  TARGET.lastIndex = copy.index + copy[0].length + 1
  return TARGET.test(sql)
}

const PROGRAM_WORD = /\bprogram\b/gi
/** Literals inside literals checked by tokenizing; deeper ones only loosely. */
const MAX_LITERAL_DEPTH = 4

/** A `copy` word and a `program` word after it. Linear, like `looseCopy`. */
function looseProgram(text: string) {
  const copy = COPY_WORD.exec(text)
  if (copy === null)
    return false
  PROGRAM_WORD.lastIndex = copy.index + copy[0].length
  return PROGRAM_WORD.test(text)
}

/** `CREATE …` objects whose body is code. */
const CODE_OBJECTS = new Set([
  'function',
  'procedure',
  'trigger',
  'rule',
])

/** Words after which a statement starts inside a body: `copy` only counts there. */
const STATEMENT_STARTS = new Set([
  'begin',
  'then',
  'else',
  'loop',
  'execute',
  'do',
])

/**
 * Feeds lexemes one by one; `true` once a literal among them may run `COPY … FROM/TO PROGRAM`. `U&'…'` literals are
 * decoded; one with a custom `UESCAPE` that has a statement-start `copy` is refused unread.
 */
class LiteralCheck {
  private previous: SqlLexeme | null = null
  private beforePrevious: SqlLexeme | null = null
  /** The last literal was `U&'…'` with a statement-start `copy`: refused if `UESCAPE` follows. */
  private unicodeCopy = false

  private readonly depth: number

  constructor(depth: number) {
    this.depth = depth
  }

  feed(lexeme: SqlLexeme): boolean {
    const unicode = isWordLexeme(this.beforePrevious, 'u') && this.previous?.kind === 'punct' && this.previous.text === '&'
    if (this.unicodeCopy && isWordLexeme(lexeme, 'uescape'))
      return true
    this.unicodeCopy = false
    this.beforePrevious = this.previous
    this.previous = lexeme
    if (lexeme.kind !== 'value' || !lexeme.literal)
      return false
    // Whether `\` escapes is unknown here (`E'…'` or not): both readings count.
    if (!unicode)
      return literalRunsProgram(lexeme.text, this.depth) || (lexeme.text.includes('\\') && literalRunsProgram(decodeEscapes(lexeme.text), this.depth))
    if (literalRunsProgram(decodeUnicodeEscapes(lexeme.text), this.depth))
      return true
    this.unicodeCopy = statementCopy(lexeme.text)
    return false
  }
}

function isWordLexeme(lexeme: SqlLexeme | null, word: string) {
  return lexeme?.kind === 'word' && lexeme.text.toLowerCase() === word
}

/** Whether `copy` starts a statement somewhere in the text. */
function statementCopy(text: string) {
  let start = true
  for (const lexeme of sqlLexemes(text)) {
    if (lexeme.kind === 'unreadable')
      return COPY_WORD.test(text)
    if (start && isWordLexeme(lexeme, 'copy'))
      return true
    start = lexeme.kind === 'end' || (lexeme.kind === 'word' && STATEMENT_STARTS.has(lexeme.text.toLowerCase()))
  }
  return false
}

/**
 * Whether literal text (a `DO` or function body, an `EXECUTE` string) may run `COPY … FROM/TO PROGRAM`: `copy` at a
 * statement start, a source or destination, then `from` or `to` and `program`, comments allowed between. Plain data
 * such as 'copy the file to program files' does not count. Fails closed: unreadable text and deep nesting count when
 * `copy` comes before a `program` word at all.
 */
function literalRunsProgram(text: string, depth: number): boolean {
  if (!COPY_WORD.test(text))
    return false
  if (depth > MAX_LITERAL_DEPTH)
    return looseProgram(text)
  const literals = new LiteralCheck(depth + 1)
  let start = true
  // Lexemes since a statement-start `copy`; -1: none.
  let sinceCopy = -1
  let direction = false
  for (const lexeme of sqlLexemes(text)) {
    if (lexeme.kind === 'unreadable')
      return looseProgram(text)
    if (literals.feed(lexeme))
      return true
    const word = lexeme.kind === 'word'
      ? lexeme.text.toLowerCase()
      : null
    if (sinceCopy >= 0 && direction && word === 'program')
      return true
    // `copy from program …` is no COPY: the table comes first.
    direction = sinceCopy >= 2 && (word === 'from' || word === 'to')
    if (lexeme.kind === 'end')
      sinceCopy = -1
    else if (start && word === 'copy')
      sinceCopy = 1
    else if (sinceCopy >= 0)
      sinceCopy++
    start = lexeme.kind === 'end' || (word !== null && STATEMENT_STARTS.has(word))
  }
  return false
}

function classify(text: string): UnsupportedCopy | null {
  if (PROGRAM.test(text))
    return 'program'
  if (STDIN.test(text))
    return 'stdin'
  return null
}

/**
 * The first statement of `sql` that is a `COPY … FROM STDIN` or `COPY … FROM/TO PROGRAM`, both of which end the PGlite
 * engine. Only the outer COPY's source or destination counts, not a query in parentheses, comments, literals or quoted
 * names. Every statement of a multi-statement query is checked. Fails closed: SQL the tokenizer cannot read for sure is
 * matched as a whole, and a literal of a `DO` or `CREATE FUNCTION | PROCEDURE | TRIGGER | RULE` statement that may run
 * `COPY … PROGRAM` counts too.
 */
export function findUnsupportedCopy(sql: string): UnsupportedCopy | null {
  const literals = new LiteralCheck(1)
  let index = 0
  // A statement whose literals can run as code: `DO`, `CREATE [OR REPLACE] FUNCTION | PROCEDURE | TRIGGER | RULE`.
  let code = false
  let create = false
  let copy = false
  let depth = 0
  let direction: 'from' | 'to' | null = null
  for (const lexeme of sqlLexemes(sql)) {
    if (lexeme.kind === 'unreadable') {
      return looseCopy(sql)
        ? classify(sql)
        : null
    }
    if (lexeme.kind === 'end') {
      index = 0
      continue
    }
    const first = index++ === 0
    const lower = lexeme.kind === 'word'
      ? lexeme.text.toLowerCase()
      : null
    if (first) {
      copy = lower === 'copy'
      code = lower === 'do'
      create = lower === 'create'
      depth = 0
      direction = null
    }
    else if (create && index <= 5 && lower !== null && CODE_OBJECTS.has(lower)) {
      code = true
    }
    // Data (INSERT, UPDATE, SELECT literals) cannot run as code but through SQL built at run time.
    if (code && literals.feed(lexeme))
      return 'program'
    if (!copy)
      continue
    const word = lexeme.kind === 'word'
      ? lexeme.text.toLowerCase()
      : null
    if (lexeme.kind === 'punct' && lexeme.text === '(')
      depth++
    else if (lexeme.kind === 'punct' && lexeme.text === ')')
      depth--
    else if (depth === 0 && direction !== null && word === 'program')
      return 'program'
    // STDIN and STDOUT both mean the client.
    else if (depth === 0 && direction === 'from' && (word === 'stdin' || word === 'stdout'))
      return 'stdin'
    direction = depth === 0 && (word === 'from' || word === 'to')
      ? word
      : null
  }
  return null
}

/** The option name, also quoted; `U&"…"` may spell it with escapes. */
const ENCODING_WORD = /\bencoding\b|\bu&"/gi

/** A `copy` word and an `encoding` word (or a `U&` name) after it. Linear, like `looseCopy`. */
function looseEncoding(sql: string) {
  const copy = COPY_WORD.exec(sql)
  if (copy === null)
    return false
  ENCODING_WORD.lastIndex = copy.index + copy[0].length
  return ENCODING_WORD.test(sql)
}

/** The option value at `index`: a literal (`U&'…'` decoded) or a bare word, and the index after it; `''` for one not readable. */
function optionValue(lexemes: readonly SqlLexeme[], index: number): { value: string, next: number } | null {
  const lexeme = lexemes[index]
  const amp = lexemes[index + 1]
  const literal = lexemes[index + 2]
  if (isWordLexeme(lexeme ?? null, 'u') && amp?.kind === 'punct' && amp.text === '&' && literal?.kind === 'value' && literal.literal) {
    return isWordLexeme(lexemes[index + 3] ?? null, 'uescape')
      ? { value: '', next: index + 3 }
      : {
          value: decodeUnicodeEscapes(literal.text),
          next: index + 3,
        }
  }
  if (lexeme?.kind === 'word' || (lexeme?.kind === 'value' && lexeme.literal))
    return { value: lexeme.text, next: index + 1 }
  return null
}

/** The unsupported encoding of the COPY starting at `start` in `statement`, or `null`. */
function copyEncodingFrom(statement: readonly SqlLexeme[], start: number): string | null {
  let depth = 0
  // Inside the parentheses of `COPY (query)`.
  let query = false
  for (let at = start + 1; at < statement.length; at++) {
    const lexeme = statement[at]
    if (lexeme?.kind === 'punct' && lexeme.text === '(') {
      if (depth === 0 && at === start + 1)
        query = true
      depth++
      continue
    }
    if (lexeme?.kind === 'punct' && lexeme.text === ')') {
      depth--
      if (depth === 0)
        query = false
      continue
    }
    const before = statement[at - 1]
    if (depth !== 1 || query || before?.kind !== 'punct' || (before.text !== '(' && before.text !== ','))
      continue
    const name = readName(statement, at)
    if (name.unreadable)
      return ''
    if (name.name !== 'encoding')
      continue
    const option = optionValue(statement, name.next)
    const after = option === null
      ? undefined
      : statement[option.next]
    if (option === null || after?.kind !== 'punct' || (after.text !== ',' && after.text !== ')'))
      continue
    if (!isSupportedClientEncoding(option.value))
      return option.value
  }
  return null
}

/**
 * The encoding of a `COPY … (ENCODING '<name>')` option that makes PGlite convert (anything but UTF8 and SQL_ASCII): it
 * loads a conversion library it cannot link, and its engine stops. Code bodies are read too, where a COPY may follow
 * `begin` and the like. `''` when unreadable SQL may carry such an option. Columns and queries in parentheses named
 * `encoding` do not count.
 */
export function findUnsupportedCopyEncoding(sql: string): string | null {
  return scanStatements(sql, {
    mayMatch: looseEncoding,
    check: (statement, inBody) => {
      const start = statement.findIndex((lexeme, index) => (index === 0 || inBody) && isWordLexeme(lexeme, 'copy'))
      return start === -1
        ? null
        : copyEncodingFrom(statement, start)
    },
    unreadable: () => '',
  })
}
