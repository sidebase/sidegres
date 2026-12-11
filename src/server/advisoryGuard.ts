import { isAdvisoryFunction } from './advisoryLocks.ts'
import { sqlLexemes } from './sqlTokens.ts'

export const SHARED_ADVISORY_WARNING = 'advisory lock call inside a larger query runs in the shared session and does not exclude other connections'

const ADVISORY_TEXT = /\bpg_(?:try_)?advisory_/i

/** `CREATE [OR REPLACE] …` objects whose body runs later, when it is called: not counted. */
const LATER_BODIES = new Set([
  'function',
  'procedure',
  'rule',
])

/**
 * Whether `sql` may call an advisory lock function: a call (`name(`, quoted or schema-qualified too) in any statement,
 * or a mention in a `DO` body. Function, procedure and rule bodies run later and are not counted; SQL that cannot be read
 * for sure counts when it mentions one. Names built at run time or written with escapes are not seen.
 */
export function callsAdvisoryElsewhere(sql: string): boolean {
  if (!ADVISORY_TEXT.test(sql))
    return false
  let index = 0
  let code = false
  let create = false
  let later = false
  let named = false
  for (const lexeme of sqlLexemes(sql)) {
    if (lexeme.kind === 'unreadable')
      return true
    if (named && lexeme.kind === 'punct' && lexeme.text === '(')
      return true
    named = false
    if (lexeme.kind === 'end') {
      index = 0
      continue
    }
    const word = lexeme.kind === 'word'
      ? lexeme.text.toLowerCase()
      : null
    if (index === 0) {
      code = word === 'do'
      create = word === 'create'
      later = false
    }
    else if (create && (word === 'or' || word === 'replace') && index <= 2) {
      index++
      continue
    }
    else if (create) {
      later = word !== null && LATER_BODIES.has(word)
      create = false
    }
    index++
    if (later)
      continue
    if (word !== null)
      named = isAdvisoryFunction(word)
    else if (lexeme.kind === 'value' && !lexeme.literal)
      named = isAdvisoryFunction(lexeme.text)
    else if (code && lexeme.kind === 'value' && ADVISORY_TEXT.test(lexeme.text))
      return true
  }
  return false
}
