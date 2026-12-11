import type { SqlLexeme } from './sqlTokens.ts'
import { decodeEscapes, decodeUnicodeEscapes } from './sqlEscapes.ts'
import { sqlLexemes } from './sqlTokens.ts'

export type Lexeme = Exclude<SqlLexeme, { kind: 'end' | 'unreadable' }>

const CODE_OBJECTS = new Set(['function', 'procedure'])
/** Literals inside literals read as statements; deeper ones only loosely. */
const MAX_BODY_DEPTH = 4

/** A name as Postgres resolves it: words fold to lower case, quoted identifiers stay. */
export function nameOf(lexeme: Lexeme | undefined): string | null {
  if (lexeme?.kind === 'word')
    return lexeme.text.toLowerCase()
  if (lexeme?.kind === 'value' && !lexeme.literal)
    return lexeme.text
  return null
}

function isWordOf(lexeme: SqlLexeme | undefined, word: string) {
  return lexeme?.kind === 'word' && lexeme.text.toLowerCase() === word
}

/** Whether a `U&` prefix (`U`, `&`) ends right before `index`. */
function unicodePrefixBefore(lexemes: readonly SqlLexeme[], index: number) {
  const amp = lexemes[index - 1]
  return amp?.kind === 'punct' && amp.text === '&' && isWordOf(lexemes[index - 2], 'u')
}

/**
 * The name starting at `index`: a word (folded), a quoted identifier, or `U&"…"` with its escapes decoded; `next` is
 * the index after it. `unreadable`: a `U&"…" UESCAPE '…'` this does not decode.
 */
export function readName(lexemes: readonly SqlLexeme[], index: number): { name: string | null, next: number, unreadable: boolean } {
  const ident = lexemes[index + 2]
  if (isWordOf(lexemes[index], 'u') && ident?.kind === 'value' && !ident.literal && unicodePrefixBefore(lexemes, index + 2)) {
    return isWordOf(lexemes[index + 3], 'uescape')
      ? { name: null, next: index + 3, unreadable: true }
      : {
          name: decodeUnicodeEscapes(ident.text),
          next: index + 3,
          unreadable: false,
        }
  }
  const lexeme = lexemes[index]
  return {
    name: lexeme?.kind === 'end' || lexeme?.kind === 'unreadable'
      ? null
      : nameOf(lexeme),
    next: index + 1,
    unreadable: false,
  }
}

/**
 * The SQL a literal at `index` may run: its text as written and, when escapes may apply (`E'…'`, `U&'…'`), decoded.
 * `null`: a `U&'…' UESCAPE` this does not decode.
 */
export function literalReadings(statement: Lexeme[], index: number): string[] | null {
  const lexeme = statement[index]
  if (lexeme?.kind !== 'value' || !lexeme.literal)
    return []
  if (unicodePrefixBefore(statement, index)) {
    return isWordOf(statement[index + 1], 'uescape')
      ? null
      : [
          lexeme.text,
          decodeUnicodeEscapes(lexeme.text),
        ]
  }
  if (lexeme.escapes === 'never' || !lexeme.text.includes('\\'))
    return [lexeme.text]
  if (lexeme.escapes === 'always') {
    return [
      decodeEscapes(lexeme.text),
    ]
  }
  // In `'…'` whether `\` escapes depends on `standard_conforming_strings`: both readings count.
  return [
    lexeme.text,
    decodeEscapes(lexeme.text),
  ]
}

/** Whether a statement is a code body: `DO` or `CREATE [OR REPLACE] FUNCTION | PROCEDURE`, whose literals run as SQL later. */
function isCode(statement: Lexeme[]) {
  const words = statement.slice(0, 4).map(lexeme => nameOf(lexeme))
  if (words[0] === 'do')
    return true
  return words[0] === 'create' && words.slice(1).some(word => word !== null && CODE_OBJECTS.has(word))
}

/** The statements of `sql` as lexemes; `null` if it cannot be read for sure. */
function statementsOf(sql: string): Lexeme[][] | null {
  const statements: Lexeme[][] = [[]]
  for (const lexeme of sqlLexemes(sql)) {
    if (lexeme.kind === 'unreadable')
      return null
    if (lexeme.kind === 'end')
      statements.push([])
    else
      statements.at(-1)?.push(lexeme)
  }
  return statements
}

export interface StatementScan<T> {
  /** Cheap test on raw text: `false` skips it, nested bodies included, unless escapes in a body may hide a match. */
  mayMatch: (text: string) => boolean
  /** The finding of one statement, or `null`. `inBody`: a piece of a code body, which may build SQL at run time. */
  check: (statement: Lexeme[], inBody: boolean) => T | null
  /** Text that may match but cannot be read for sure, or is nested too deep: the fail-closed finding. */
  unreadable: (text: string) => T
}

/** Escapes (`E'…'`, `U&'…'`) in text that may hold a code body: `mayMatch` cannot see through them. */
const ESCAPE_MARK = /\\|\bu&/i
const CODE_WORD = /\b(?:do|function|procedure)\b/i

/** Whether `sql`, as written or with its escapes decoded, may match. */
function mayHide<T>(sql: string, options: StatementScan<T>) {
  return [
    sql,
    decodeEscapes(sql),
    decodeUnicodeEscapes(sql),
  ].some(text => options.mayMatch(text))
}

function scan<T>(sql: string, depth: number, options: StatementScan<T>): T | null {
  const escapedBody = ESCAPE_MARK.test(sql) && (depth > 1 || CODE_WORD.test(sql))
  if (!options.mayMatch(sql) && !escapedBody)
    return null
  if (depth > MAX_BODY_DEPTH)
    return options.unreadable(sql)
  const statements = statementsOf(sql)
  if (statements === null) {
    // A literal in a body is often no SQL at all (a regex like '^\d$'): only text that may match fails closed.
    return mayHide(sql, options)
      ? options.unreadable(sql)
      : null
  }
  for (const statement of statements) {
    const found = options.check(statement, depth > 1)
    if (found !== null)
      return found
    // Inside a body every literal may be SQL built at run time (`EXECUTE '…'`).
    if (depth === 1 && !isCode(statement))
      continue
    for (const index of statement.keys()) {
      const readings = literalReadings(statement, index)
      if (readings === null)
        return options.unreadable(sql)
      for (const text of readings) {
        const inner = scan(text, depth + 1, options)
        if (inner !== null)
          return inner
      }
    }
  }
  return null
}

/**
 * Runs `check` on every statement of `sql`, and on the literals of code bodies (`DO`, `CREATE FUNCTION | PROCEDURE`)
 * read as SQL, nested up to a depth. Fails closed: unreadable or too deeply nested text that `mayMatch` is `unreadable`.
 */
export function scanStatements<T>(sql: string, options: StatementScan<T>): T | null {
  return scan(sql, 1, options)
}
