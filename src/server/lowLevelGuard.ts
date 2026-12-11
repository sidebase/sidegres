import type { Lexeme } from './codeBodies.ts'
import { literalReadings, readName, scanStatements } from './codeBodies.ts'

/** Internal functions that run an encoding conversion: a call stops the PGlite engine. */
const CONVERSION_SYMBOLS = new Set(['pg_convert', 'pg_convert_to', 'pg_convert_from'])
/** Libraries in PGlite's `$libdir` whose functions stop its engine (conversions) or whose load breaks later loads. */
const BROKEN_LIBRARY = /_and_|^euc|^libpqwalreceiver$/
const LIBRARY_REASON = 'PGlite cannot run the encoding conversion libraries, and loading the replication library breaks every later library load'
export const CONVERSION_FUNCTION_ERROR = 'functions bound to pg_convert, pg_convert_to or pg_convert_from are not supported: PGlite cannot run encoding conversions, and a call stops its engine'
export const SETTINGS_FUNCTION_ERROR = 'functions bound to set_config_by_name are not supported: an alias of set_config would change locked settings past the server\'s guard'
/** Internal functions an alias may not be bound to, with the reason. */
const REFUSED_SYMBOLS = new Map([
  ...[...CONVERSION_SYMBOLS].map(symbol => [symbol, CONVERSION_FUNCTION_ERROR] as const),
  ['set_config_by_name', SETTINGS_FUNCTION_ERROR],
])
export const BROKEN_LIBRARY_ERROR = `functions in LANGUAGE C from the encoding conversion or replication libraries are not supported: ${LIBRARY_REASON}`
export const CONVERSION_ERROR = 'CREATE CONVERSION, ALTER CONVERSION and statements over pg_conversion other than plain queries are not supported: PGlite cannot run encoding conversions, and trying stops its engine'

const MAY_MATCH = /\blanguage\b|\bconversion\b|\bpg_conversion\b|\bu&"/i
const DATA_CHANGES = new Set([
  'update',
  'insert',
  'delete',
  'merge',
  'truncate',
  'copy',
])
/** Statements that only read: a view, rule, function or COPY over pg_conversion could write it later. */
const QUERIES = new Set(['select', 'with', 'table', 'values'])

function wordAt(statement: Lexeme[], index: number) {
  const lexeme = statement[index]
  return lexeme?.kind === 'word'
    ? lexeme.text.toLowerCase()
    : null
}

/** The language named after `LANGUAGE` at `index`: a name, a quoted identifier or (deprecated) a string literal. */
function languageAt(statement: Lexeme[], index: number) {
  const lexeme = statement[index]
  if (lexeme?.kind === 'value' && lexeme.literal)
    return lexeme.text.toLowerCase()
  return readName(statement, index).name
}

/** The routine's own name, without its schema. */
function routineName(statement: Lexeme[], words: Array<string | null>) {
  const at = words.findIndex(word => word === 'function' || word === 'procedure')
  const first = readName(statement, at + 1)
  const dot = statement[first.next]
  return dot?.kind === 'punct' && dot.text === '.'
    ? readName(statement, first.next + 1).name
    : first.name
}

/** The readings of the first literal after `AS` (`'…'`, `E'…'`, `U&'…'`): `[]` without one, `null` if unreadable. */
function definitionReadings(statement: Lexeme[], words: Array<string | null>): string[] | null {
  for (const [index, word] of words.entries()) {
    if (word !== 'as')
      continue
    const literal = words[index + 1] === 'u' && statement[index + 2]?.kind === 'punct'
      ? index + 3
      : index + 1
    const lexeme = statement[literal]
    if (lexeme?.kind === 'value' && lexeme.literal)
      return literalReadings(statement, literal)
  }
  return []
}

function libraryName(file: string) {
  return (file.split(/[/\\]/).at(-1) ?? '').replace(/\.(?:so|dylib|dll)$/i, '').toLowerCase()
}

/** Why a routine in `LANGUAGE internal` or `C` may not be created: one bound to a refused internal function or a broken library. */
function lowLevelRefusal(statement: Lexeme[], words: Array<string | null>, language: string): string | null {
  const readings = definitionReadings(statement, words)
  if (language === 'internal') {
    if (readings === null)
      return CONVERSION_FUNCTION_ERROR
    // An empty symbol names the function itself.
    const symbols = readings.map(text => text === ''
      ? routineName(statement, words)
      : text)
    for (const symbol of symbols) {
      const refusal = symbol === null
        ? undefined
        : REFUSED_SYMBOLS.get(symbol)
      if (refusal !== undefined)
        return refusal
    }
    return null
  }
  if (readings === null)
    return BROKEN_LIBRARY_ERROR
  return readings.some(file => BROKEN_LIBRARY.test(libraryName(file)))
    ? BROKEN_LIBRARY_ERROR
    : null
}

/** Why the statement may not run; `null` if it may. Reads statements inside code bodies too. */
function statementRefusal(statement: Lexeme[]): string | null {
  const words = statement.map((_, index) => wordAt(statement, index))
  const routine = words.includes('function') || words.includes('procedure')
  for (const [index, word] of words.entries()) {
    if (routine && word === 'language') {
      const language = languageAt(statement, index + 1)
      const refusal = language === 'internal' || language === 'c'
        ? lowLevelRefusal(statement, words, language)
        : null
      if (refusal !== null)
        return refusal
    }
    if ((word === 'create' || word === 'alter') && (words[index + 1] === 'conversion' || (words[index + 1] === 'default' && words[index + 2] === 'conversion')))
      return CONVERSION_ERROR
  }
  if (!statement.some((_, index) => readName(statement, index).name === 'pg_conversion'))
    return null
  const first = words[0]
  const query = first !== null && first !== undefined && QUERIES.has(first)
  return query && !words.some(word => word !== null && DATA_CHANGES.has(word))
    ? null
    : CONVERSION_ERROR
}

/**
 * Why `sql` may not run, if it creates a function or procedure bound to an internal conversion function (an alias of
 * `pg_convert_to` would convert past the conversion guard) or to a C library that breaks the engine, creates or alters a conversion, or names `pg_conversion`
 * in anything but a plain query (the server turns off the default conversions PGlite cannot run; a view, rule,
 * function or COPY over it could turn them on again). Code bodies are read too; unreadable SQL that may hold
 * such a statement is refused.
 */
export function findLowLevelObject(sql: string): string | null {
  return scanStatements(sql, {
    mayMatch: text => MAY_MATCH.test(text),
    check: statementRefusal,
    unreadable: () => `the statement may create a low-level object, and the server cannot read it for sure: ${LIBRARY_REASON}`,
  })
}
