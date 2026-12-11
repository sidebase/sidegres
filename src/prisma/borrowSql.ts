export type TransactionControl = 'begin' | 'commit' | 'rollback'

export interface BorrowSql {
  readonly control: TransactionControl | null
  readonly deallocateAll: boolean
  readonly canBorrow: boolean
  readonly canLend: boolean
}

const BORROWABLE_COMMANDS = new Set([
  'select',
  'insert',
  'update',
  'delete',
  'merge',
  'with',
  'table',
  'values',
])
const PLAIN_BEGIN = /^(?:begin(?: (?:transaction|work))?|start transaction)$/
const PLAIN_COMMIT = /^(?:commit|end)(?: (?:transaction|work))?$/
const PLAIN_ROLLBACK = /^(?:rollback|abort)(?: (?:transaction|work))?$/
const DEALLOCATE_ALL = /^deallocate(?: prepare)? all$/
const NO_LEND = /^(?:declare|lock|set (?:transaction|session characteristics))\b/
const TRANSACTION_START = /^(?:begin\b|start transaction\b)/
const UNKNOWN: BorrowSql = {
  control: null,
  deallocateAll: false,
  canBorrow: false,
  canLend: false,
}

function quotedEnd(sql: string, start: number, quote: string, escapes: boolean) {
  for (let at = start; at < sql.length; at++) {
    const char = sql[at]
    if (char === '\\' && quote === '\'') {
      // Ordinary strings can use either backslash mode, depending on the session.
      if (!escapes) {
        return -1
      }
      at++
    }
    else if (char === quote) {
      if (sql[at + 1] !== quote) {
        return at + 1
      }
      at++
    }
  }
  return -1
}

function commentEnd(sql: string, start: number) {
  let depth = 1
  for (let at = start; at < sql.length - 1; at++) {
    if (sql.startsWith('/*', at)) {
      depth++
      at++
    }
    else if (sql.startsWith('*/', at)) {
      if (--depth === 0) {
        return at + 2
      }
      at++
    }
  }
  return -1
}

/** Uses only leading tokens. Quoted values and identifiers never contribute keywords or separators. */
export function classifyBorrowSql(sql: string): BorrowSql {
  const tokenPattern = /[ \t\n\r\f\v]+|--[^\n\r]*|\/\*|E'|['"]|\$(?:[A-Z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)?\$|[A-Z_\u0080-\uFFFF][\w$\u0080-\uFFFF]*|./isy
  let words: string[] = []
  let statementCount = 0
  let first = ''
  let canBorrow = true
  let canLend = true

  function finishStatement() {
    if (words.length === 0) {
      return
    }
    const head = words.join(' ')
    if (statementCount++ === 0) {
      first = head
    }
    canBorrow &&= BORROWABLE_COMMANDS.has(words[0] ?? '')
    canLend &&= !NO_LEND.test(head) && (!TRANSACTION_START.test(head) || PLAIN_BEGIN.test(head))
    words = []
  }

  while (tokenPattern.lastIndex < sql.length) {
    const token = tokenPattern.exec(sql)?.[0]
    if (token === undefined) {
      return UNKNOWN
    }
    if (token === ';') {
      finishStatement()
      continue
    }
    if (/^[ \t\n\r\f\v]/.test(token) || token.startsWith('--')) {
      continue
    }
    let end = tokenPattern.lastIndex
    if (token === '/*') {
      end = commentEnd(sql, end)
      if (end < 0) {
        return UNKNOWN
      }
      tokenPattern.lastIndex = end
      continue
    }
    let word = token.toLowerCase()
    if (token.endsWith('\'') || token === '"') {
      end = quotedEnd(sql, end, token === '"'
        ? '"'
        : '\'', token.length === 2)
      word = '?'
    }
    else if (token.startsWith('$') && token.length > 1) {
      const closing = sql.indexOf(token, end)
      end = closing === -1
        ? -1
        : closing + token.length
      word = '?'
    }
    if (end < 0) {
      return UNKNOWN
    }
    tokenPattern.lastIndex = end
    if (words.length < 4) {
      words.push(word)
    }
  }
  finishStatement()
  const single = statementCount === 1
  let control: TransactionControl | null = null
  if (single) {
    if (PLAIN_BEGIN.test(first)) {
      control = 'begin'
    }
    else if (PLAIN_COMMIT.test(first)) {
      control = 'commit'
    }
    else if (PLAIN_ROLLBACK.test(first)) {
      control = 'rollback'
    }
  }
  return {
    control,
    deallocateAll: single && DEALLOCATE_ALL.test(first),
    canBorrow,
    canLend,
  }
}
