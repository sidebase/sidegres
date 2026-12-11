import { sqlTokens } from './sqlTokens.ts'

const SNAPSHOT_WORD = /snapshot/i
const SPACE = /^\s+$/
/** For SQL the tokenizer cannot read for sure: either anywhere. */
const LOOSE = /\bpg_export_snapshot\b|\bset\s+transaction\s+snapshot\b/i

/**
 * Whether `sql` exports or imports a synchronized snapshot (`pg_export_snapshot()`, `SET TRANSACTION SNAPSHOT`), as
 * parallel `pg_dump -j` does. Its workers would wait forever for the leader's transaction: all connections share one
 * session. Comments and literals are skipped; SQL the tokenizer cannot read for sure is matched as a whole.
 */
export function usesSynchronizedSnapshot(sql: string): boolean {
  if (!SNAPSHOT_WORD.test(sql))
    return false
  // Significant tokens of the statement so far (up to three), and whether the last one names pg_export_snapshot.
  let head: string[] = []
  let exportName = false
  for (const token of sqlTokens(sql)) {
    if (token.kind === 'unterminated')
      return LOOSE.test(sql)
    if (token.kind === 'comment' || (token.kind === 'other' && SPACE.test(token.text)))
      continue
    if (token.kind === 'other' && token.text === ';') {
      head = []
      exportName = false
      continue
    }
    const text = token.kind === 'other'
      ? token.text.toLowerCase()
      : token.kind === 'identifier'
        ? token.text.slice(1, -1)
        : null
    if (exportName && text === '(')
      return true
    // A quoted name matches only in lower case, as in Postgres.
    exportName = text === 'pg_export_snapshot'
    if (head.length < 3) {
      head.push(token.kind === 'other'
        ? text ?? ''
        : '')
      if (head.join(' ') === 'set transaction snapshot')
        return true
    }
  }
  return false
}
