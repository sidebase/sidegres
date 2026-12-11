/** Lexical pieces of SQL, as far as needed to find literals, comments and statement ends. */
export type SqlToken
  = | { kind: 'comment' | 'identifier' | 'literal' | 'number' | 'parameter' | 'other', text: string }
    /** Not closed, or not readable for sure (a `\'` in a plain literal, a bare `$`): stops the scan. */
    | { kind: 'unterminated', of: 'comment' | 'identifier' | 'literal', text: string }

// Postgres identifiers (dollar-quote tags too) take any non-ASCII character.
const IDENT_CHAR = /[\w$\P{ASCII}]/u
const IDENT_START = /[A-Z_\P{ASCII}]/iu
const IDENT_RUN = /[\w$\P{ASCII}]+/uy

/** The run of identifier characters before a position: none, one that started like an identifier, or another (`1`, `$1`). */
type Run = 'none' | 'identifier' | 'other'

/** The run after `text`, given the run before it. Walks back only over `text`: linear over the whole scan. */
function runAfter(before: Run, text: string): Run {
  let start = text.length
  while (start > 0 && IDENT_CHAR.test(text[start - 1] ?? ''))
    start--
  if (start === text.length)
    return 'none'
  if (start === 0 && before !== 'none')
    return before
  return IDENT_START.test(text[start] ?? '')
    ? 'identifier'
    : 'other'
}
const LINE_END = /[\n\r]/g
/** Postgres numeric constants: hex, octal, binary, decimals with exponent, `_` between digits. A sign is an operator. */
const NUMBER = /0x(?:_?[\dA-F])+|0o(?:_?[0-7])+|0b(?:_?[01])+|(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:e[+-]?\d(?:_?\d)*)?/iy
const TAG = /\$(?:(?:[^\W\d]|\P{ASCII})(?:\w|\P{ASCII})*)?\$/uy

/**
 * End of a `'…'` literal opened at `open` (after the quote), or -1. `backslash`: `E'…'`, where `\` escapes. In a plain
 * literal `\'` is -1 as well: with `standard_conforming_strings` off (a client may SET it) it would not close.
 */
function quoteEnd(sql: string, open: number, backslash: boolean) {
  for (let index = open; index < sql.length; index++) {
    const char = sql[index]
    if (char === '\\' && (backslash || sql[index + 1] === `'`)) {
      if (!backslash)
        return -1
      index++
    }
    else if (char === `'`) {
      if (sql[index + 1] !== `'`)
        return index + 1
      index++
    }
  }
  return -1
}

/** End of a `"…"` identifier opened at `open` (after the quote), or -1. */
function identEnd(sql: string, open: number) {
  for (let index = open; index < sql.length; index++) {
    if (sql[index] === '"') {
      if (sql[index + 1] !== '"')
        return index + 1
      index++
    }
  }
  return -1
}

/** End of a nested block comment opened at `open` (after `/*`), or -1. */
function commentEnd(sql: string, open: number) {
  let depth = 1
  for (let index = open; index < sql.length - 1; index++) {
    const pair = sql.slice(index, index + 2)
    if (pair === '/*') {
      depth++
      index++
    }
    else if (pair === '*/') {
      depth--
      index++
      if (depth === 0)
        return index + 1
    }
  }
  return -1
}

/**
 * Splits SQL into tokens: comments (`--`, nested `/* *\/`), quoted identifiers, string literals (`'…'`, `E'…'`,
 * `$tag$…$tag$`), numeric constants, parameters (`$1`), names and single other characters. An `unterminated` token ends the scan.
 */
export function* sqlTokens(sql: string): Generator<SqlToken> {
  let index = 0
  let run: Run = 'none'
  while (index < sql.length) {
    const char = sql[index] ?? ''
    const afterIdent = run === 'identifier'
    let end: number
    let kind: 'comment' | 'identifier' | 'literal' | 'number' | 'parameter' | 'other'
    let name = false
    if (char === '-' && sql[index + 1] === '-') {
      // Like Postgres: a line comment ends at LF or CR.
      LINE_END.lastIndex = index
      end = LINE_END.exec(sql)?.index ?? sql.length
      kind = 'comment'
    }
    else if (char === '/' && sql[index + 1] === '*') {
      end = commentEnd(sql, index + 2)
      kind = 'comment'
    }
    else if (char === '"') {
      end = identEnd(sql, index + 1)
      kind = 'identifier'
    }
    else if (char === `'` || ((char === 'E' || char === 'e') && sql[index + 1] === `'` && !afterIdent)) {
      const backslash = char !== `'`
      end = quoteEnd(sql, index + (backslash ? 2 : 1), backslash)
      kind = 'literal'
    }
    else if (char === '$' && !afterIdent) {
      const digits = /\$\d+/y
      digits.lastIndex = index
      TAG.lastIndex = index
      const parameter = digits.exec(sql)
      if (parameter !== null) {
        end = index + parameter[0].length
        kind = 'parameter'
      }
      else {
        const tag = TAG.exec(sql)
        const close = tag === null
          ? -1
          : sql.indexOf(tag[0], index + tag[0].length)
        end = close === -1 || tag === null
          ? -1
          : close + tag[0].length
        kind = 'literal'
      }
    }
    else if (!afterIdent && (/\d/.test(char) || (char === '.' && /\d/.test(sql[index + 1] ?? '')))) {
      NUMBER.lastIndex = index
      end = index + (NUMBER.exec(sql)?.[0].length ?? 1)
      kind = 'number'
    }
    else if (run === 'none' && IDENT_START.test(char)) {
      // A whole name at once: `$`, `E'` and digits inside it are part of it.
      IDENT_RUN.lastIndex = index
      end = index + (IDENT_RUN.exec(sql)?.[0].length ?? 1)
      kind = 'other'
      name = true
    }
    else {
      end = index + 1
      kind = 'other'
    }
    if (end === -1) {
      yield {
        kind: 'unterminated',
        of: kind === 'comment' || kind === 'identifier'
          ? kind
          : 'literal',
        text: sql.slice(index),
      }
      return
    }
    const text = sql.slice(index, end)
    run = name
      ? 'identifier'
      : runAfter(run, text)
    yield { kind, text }
    index = end
  }
}

/** Words (identifier characters run together), values (literals, quoted identifiers, parameters) and punctuation. */
export type SqlLexeme
  = | { kind: 'word' | 'punct', text: string }
    /**
     * `literal`: a string literal, not a quoted identifier or parameter. `escapes` of a literal: `always` for `E'…'`,
     * `never` for `$tag$…$tag$`, unset for `'…'` (backslashes escape only with `standard_conforming_strings` off).
     */
    | { kind: 'value', text: string, literal: boolean, escapes?: 'always' | 'never' }
    /** `;`, and once more after the last statement. */
    | { kind: 'end' }
    /** The rest cannot be read for sure: the last lexeme. */
    | { kind: 'unreadable' }

function literalText(text: string) {
  if (text.startsWith('$'))
    return text.slice(text.indexOf('$', 1) + 1, text.lastIndexOf('$', text.length - 2))
  const quoted = text.startsWith(`'`)
    ? text
    : text.slice(1)
  return quoted.slice(1, -1).replaceAll(`''`, `'`)
}

function literalEscapes(text: string): { escapes?: 'always' | 'never' } {
  if (text.startsWith('$'))
    return { escapes: 'never' }
  return text.startsWith(`'`)
    ? {}
    : { escapes: 'always' }
}

const WORD_CHAR = /[\w\P{ASCII}]/u
const SPACE = /\s/

/** `sqlTokens` as lexemes, streamed: comments and whitespace separate words and are dropped. */
export function* sqlLexemes(sql: string): Generator<SqlLexeme> {
  let word: string | null = null
  for (const token of sqlTokens(sql)) {
    const continuesWord = token.kind === 'other' && WORD_CHAR.test(token.text)
    if (word !== null && !continuesWord) {
      yield { kind: 'word', text: word }
      word = null
    }
    if (token.kind === 'unterminated') {
      yield { kind: 'unreadable' }
      return
    }
    if (continuesWord) {
      word = (word ?? '') + token.text
    }
    else if (token.kind === 'literal') {
      yield {
        kind: 'value',
        text: literalText(token.text),
        literal: true,
        ...literalEscapes(token.text),
      }
    }
    else if (token.kind === 'identifier') {
      yield {
        kind: 'value',
        text: token.text.slice(1, -1).replaceAll('""', '"'),
        literal: false,
      }
    }
    else if (token.kind === 'parameter') {
      yield { kind: 'value', text: token.text, literal: false }
    }
    else if (token.kind === 'number') {
      yield { kind: 'word', text: token.text }
    }
    else if (token.kind === 'other' && token.text === ';') {
      yield { kind: 'end' }
    }
    else if (token.kind === 'other' && !SPACE.test(token.text)) {
      yield { kind: 'punct', text: token.text }
    }
  }
  if (word !== null)
    yield { kind: 'word', text: word }
  yield { kind: 'end' }
}
