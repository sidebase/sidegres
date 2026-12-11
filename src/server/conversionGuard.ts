import type { Lexeme } from './codeBodies.ts'
import { nameOf, readName, scanStatements } from './codeBodies.ts'
import { cleanEncoding, isSupportedClientEncoding } from './settingsGuard.ts'

/** LATIN1 to UTF8 is built into the main wasm module; every other conversion loads a library PGlite cannot link. */
const FROM_ONLY_ENCODINGS = new Set(['latin1', 'iso88591'])
/** UTF8 is the server encoding, SQL_ASCII converts nothing. */
const isTarget = isSupportedClientEncoding
const isSource = (name: string) => isSupportedClientEncoding(name) || FROM_ONLY_ENCODINGS.has(cleanEncoding(name))
/** Arguments that name an encoding, by function: their (1-based) positions. */
const ENCODING_ARGUMENTS: Record<string, { from: number[], to: number[] }> = {
  convert: {
    from: [2],
    to: [3],
  },
  convert_from: {
    from: [2],
    to: [],
  },
  convert_to: {
    from: [],
    to: [2],
  },
}
/** Words before a name that make it a declaration, not a call. */
const DECLARATIONS = new Set([
  'function',
  'procedure',
  'routine',
  'aggregate',
])
/** The names only: comments may stand between a name and its `(`. `U&"…"` names may spell them with escapes. */
const NAME_WORD = /\bconvert(?:_to|_from)?\b|\bu&"/i
const REASON = 'PGlite cannot run encoding conversions, and trying stops its engine (only UTF8 and SQL_ASCII work, and convert_from from LATIN1)'

function isPunct(lexeme: Lexeme | undefined, text: string) {
  return lexeme?.kind === 'punct' && lexeme.text === text
}

/** The encoding an argument names: a string literal, optionally cast (`'LATIN1'::name`); `null` for anything else. */
function literalEncoding(argument: Lexeme[]): string | null {
  const [first, ...cast] = argument
  if (first?.kind !== 'value' || !first.literal)
    return null
  if (cast.length === 0)
    return first.text
  const [colon, second, type, ...rest] = cast
  return isPunct(colon, ':') && isPunct(second, ':') && type?.kind === 'word' && rest.length === 0
    ? first.text
    : null
}

/** Why the call `name(arguments…)` may not run, or `null`. */
function callRefusal(name: string, args: Lexeme[][]): string | null {
  const positions = ENCODING_ARGUMENTS[name]
  if (positions === undefined)
    return null
  const checks = [
    ...positions.from.map(position => ({ position, allowed: isSource })),
    ...positions.to.map(position => ({ position, allowed: isTarget })),
  ]
  for (const { position, allowed } of checks) {
    const argument = args[position - 1]
    if (argument === undefined)
      continue
    const encoding = literalEncoding(argument)
    if (encoding === null)
      return `${name} with an encoding that is not a string literal is not supported: ${REASON}`
    if (!allowed(encoding))
      return `${name} with encoding "${encoding}" is not supported: ${REASON}`
  }
  return null
}

const UNREADABLE = `the statement may call an encoding conversion, and the server cannot read it for sure: ${REASON}`

/** Why the (possibly qualified) call whose name starts at `index` may not run; `null` for a call that may, or none. */
function refusalAt(statement: Lexeme[], index: number): string | null {
  // Inside a qualified or `U&` name: read from its start.
  if (isPunct(statement[index - 1], '.') || isPunct(statement[index - 1], '&'))
    return null
  const first = readName(statement, index)
  const qualified = isPunct(statement[first.next], '.')
  const second = qualified
    ? readName(statement, first.next + 1)
    : null
  if (first.unreadable || second?.unreadable === true)
    return UNREADABLE
  const name = second === null
    ? first.name
    : second.name
  const open = (second ?? first).next
  if (name === null || ENCODING_ARGUMENTS[name] === undefined || !isPunct(statement[open], '('))
    return null
  if (qualified && first.name !== 'pg_catalog')
    return null
  const declared = nameOf(statement[index - 1])
  if (declared !== null && DECLARATIONS.has(declared))
    return null
  const args = readArguments(statement, open + 1)
  return args === null
    ? `${name} with an encoding the server cannot read is not supported: ${REASON}`
    : callRefusal(name, args)
}

/** The top-level arguments of a call whose `(` comes before `start`; `null` if it does not close. */
function readArguments(lexemes: Lexeme[], start: number): Lexeme[][] | null {
  const args: Lexeme[][] = [[]]
  let depth = 0
  for (let index = start; index < lexemes.length; index++) {
    const lexeme = lexemes[index]
    if (lexeme === undefined)
      break
    if (isPunct(lexeme, '(') || isPunct(lexeme, '[')) {
      depth++
    }
    else if (isPunct(lexeme, ')') || isPunct(lexeme, ']')) {
      if (depth === 0)
        return args
      depth--
    }
    else if (depth === 0 && isPunct(lexeme, ',')) {
      args.push([])
      continue
    }
    args.at(-1)?.push(lexeme)
  }
  return null
}

/**
 * Why `sql` may not run, if it calls `convert`, `convert_to` or `convert_from` (also `pg_catalog.`-qualified or as
 * quoted names) with an encoding that makes PGlite load a conversion library: it cannot link one, and its engine
 * stops. Allowed: UTF8, UNICODE and SQL_ASCII, and LATIN1 as source of `convert_from`/`convert`. Fails closed: an
 * encoding that is not a string literal, a call that does not close, unreadable SQL with such a call, and code bodies
 * (`DO`, `CREATE FUNCTION | PROCEDURE`) are read like statements.
 */
export function findUnsupportedConversion(sql: string): string | null {
  return scanStatements(sql, {
    mayMatch: text => NAME_WORD.test(text),
    // SQL a body builds at run time (`format`, `||`) is not read: the engine has no default conversions it cannot run (createPGlite).
    check: statement => statement.reduce<string | null>((found, _lexeme, index) => found ?? refusalAt(statement, index), null),
    unreadable: () => UNREADABLE,
  })
}
