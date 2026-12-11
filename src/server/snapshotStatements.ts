import { sqlLexemes } from './sqlTokens.ts'

/** Statements that always take a snapshot. Transaction control, SET, SHOW, LOCK and LISTEN take none. */
const SNAPSHOT_WORDS = new Set([
  'select',
  'insert',
  'update',
  'delete',
  'merge',
  'with',
  'values',
  'table',
])

/**
 * Statements that end a transaction: a snapshot before them belongs to no transaction that is open after. Not `BEGIN`:
 * in `SELECT 1; BEGIN` it turns the implicit transaction, snapshot included, into an explicit one.
 */
const END_WORDS = new Set([
  'commit',
  'end',
  'rollback',
  'abort',
])

/**
 * What `sql` does to the open transaction's snapshot: `taken` if a statement after its last transaction end surely
 * takes one (after it, `SET TRANSACTION ISOLATION LEVEL` fails), `ended` if it ends a transaction and takes none after,
 * else `unchanged`. `ROLLBACK TO` counts as an end too (fewer loans, never wrong); unreadable SQL as `unchanged`.
 */
export type SnapshotEffect = 'taken' | 'ended' | 'unchanged'

export function snapshotEffect(sql: string): SnapshotEffect {
  let first = true
  let taken = false
  let ended = false
  for (const lexeme of sqlLexemes(sql)) {
    if (lexeme.kind === 'unreadable')
      return 'unchanged'
    if (lexeme.kind === 'end') {
      first = true
      continue
    }
    if (first && lexeme.kind === 'word') {
      const word = lexeme.text.toLowerCase()
      if (SNAPSHOT_WORDS.has(word)) {
        taken = true
      }
      else if (END_WORDS.has(word)) {
        taken = false
        ended = true
      }
    }
    if (!(lexeme.kind === 'punct' && lexeme.text === '('))
      first = false
  }
  if (taken)
    return 'taken'
  return ended
    ? 'ended'
    : 'unchanged'
}
