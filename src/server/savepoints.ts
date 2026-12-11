import type { SqlLexeme } from './sqlTokens.ts'
import { Buffer } from 'node:buffer'
import { BackendMessageType } from '../protocol/index.ts'
import { sqlLexemes } from './sqlTokens.ts'

/**
 * What a statement does to the savepoints of the open transaction. `end`: the transaction ends (COMMIT, ROLLBACK).
 * `name` null: one not read for sure (`U&"…"`, over 63 bytes), which matches no other.
 */
export type SavepointOp
  = | { kind: 'savepoint' | 'rollback' | 'release', name: string | null }
    | { kind: 'end' }

const COMMAND_COMPLETE = BackendMessageType.CommandComplete.charCodeAt(0)
const EMPTY_QUERY = BackendMessageType.EmptyQueryResponse.charCodeAt(0)
const TRANSACTION_ENDS = new Set(['commit', 'end', 'abort'])

function word(lexeme: SqlLexeme | undefined) {
  return lexeme?.kind === 'word'
    ? lexeme.text.toLowerCase()
    : null
}

const NAME_BYTES = 63

/**
 * The savepoint name ending a statement at `at`, as Postgres folds it: unquoted ASCII lower case, quoted as written.
 * Null for anything else.
 */
function savepointName(lexemes: SqlLexeme[], at: number) {
  const lexeme = lexemes[at]
  let name: string | null = null
  if (lexeme?.kind === 'word')
    name = lexeme.text.replace(/[A-Z]+/g, upper => upper.toLowerCase())
  else if (lexeme?.kind === 'value' && !lexeme.literal && !lexeme.text.startsWith('$'))
    name = lexeme.text
  return name === null || lexemes.length > at + 1 || Buffer.byteLength(name) > NAME_BYTES
    ? null
    : name
}

function statementOp(lexemes: SqlLexeme[]): SavepointOp | null {
  let at = 0
  const first = word(lexemes[at++])
  if (first === 'savepoint') {
    return {
      kind: 'savepoint',
      name: savepointName(lexemes, at),
    }
  }
  if (first === 'release') {
    if (word(lexemes[at]) === 'savepoint')
      at++
    return {
      kind: 'release',
      name: savepointName(lexemes, at),
    }
  }
  if (first === 'rollback') {
    if (word(lexemes[at]) === 'work' || word(lexemes[at]) === 'transaction')
      at++
    if (word(lexemes[at]) !== 'to') {
      return word(lexemes[at]) === 'prepared'
        ? null
        : { kind: 'end' }
    }
    at++
    if (word(lexemes[at]) === 'savepoint')
      at++
    return {
      kind: 'rollback',
      name: savepointName(lexemes, at),
    }
  }
  return first !== null && TRANSACTION_ENDS.has(first)
    ? { kind: 'end' }
    : null
}

/**
 * The savepoint effect of each non-empty statement of `sql`, in order; `null` for other statements. Null as a whole when
 * Postgres may split `sql` differently: `BEGIN ATOMIC` bodies hold `;`.
 */
export function savepointOps(sql: string): Array<SavepointOp | null> | null {
  return savepointPlan(sql, Infinity)?.ops ?? null
}

/** `savepointOps` keeping only the first `limit` ops; `count` is how many statements there are (a huge batch stays small). */
export function savepointPlan(sql: string, limit: number): { ops: Array<SavepointOp | null>, count: number } | null {
  const ops: Array<SavepointOp | null> = []
  let count = 0
  let statement: SqlLexeme[] = []
  let previous: string | null = null
  function end() {
    if (statement.length > 0) {
      if (count < limit)
        ops.push(statementOp(statement))
      count++
    }
    statement = []
  }
  for (const lexeme of sqlLexemes(sql)) {
    if (lexeme.kind === 'unreadable')
      return { ops, count }
    const current = word(lexeme)
    if (previous === 'begin' && current === 'atomic')
      return null
    previous = current
    if (lexeme.kind === 'end')
      end()
    else if (statement.length < 8)
      statement.push(lexeme)
  }
  end()
  return { ops, count }
}

/** Statements of a response that completed: one CommandComplete or EmptyQueryResponse each. */
export function completedStatements(response: Buffer): number {
  let count = 0
  for (let at = 0; at + 5 <= response.length;) {
    const length = response.readInt32BE(at + 1)
    if (length < 4)
      break
    const type = response[at]
    if (type === COMMAND_COMPLETE || type === EMPTY_QUERY)
      count++
    at += 1 + length
  }
  return count
}

const SAVEPOINT_TAGS = new Set(['SAVEPOINT', 'RELEASE', 'ROLLBACK'])

/** Whether a CommandComplete of the response is a savepoint command's (`SAVEPOINT`, `RELEASE`, `ROLLBACK`). */
export function hasSavepointTag(response: Buffer): boolean {
  for (let at = 0; at + 5 <= response.length;) {
    const length = response.readInt32BE(at + 1)
    if (length < 4)
      break
    if (response[at] === COMMAND_COMPLETE && SAVEPOINT_TAGS.has(response.toString('latin1', at + 5, at + length).replace(/\0$/, '')))
      return true
    at += 1 + length
  }
  return false
}

/**
 * The savepoints of one connection's open transaction, and its transaction-level advisory locks with the savepoint depth
 * they were taken at: `ROLLBACK TO` releases those taken after the savepoint, as Postgres does, `RELEASE` hands them
 * to the enclosing level.
 */
export class SavepointStack<Hold> {
  private names: Array<string | null> = []
  private holds: Array<{ hold: Hold, depth: number }> = []
  /** A name not read for sure was used: which savepoint ROLLBACK TO and RELEASE hit is unknown until the transaction ends. */
  private lost = false

  /** Remembers a transaction-level lock taken now. */
  took(hold: Hold) {
    this.holds.push({ hold, depth: this.names.length })
  }

  /** Applies a completed statement; returns the locks it releases. */
  apply(op: SavepointOp): Hold[] {
    if (op.kind === 'end')
      return this.clear()
    if (op.name === null)
      this.lost = true
    if (op.kind === 'savepoint') {
      this.names.push(op.name)
      return []
    }
    if (this.lost)
      return []
    const index = this.names.lastIndexOf(op.name)
    // Unknown here (set in a statement this connection did not see complete): keep the locks to the transaction's end.
    if (index < 0)
      return []
    if (op.kind === 'release') {
      this.names.length = index
      for (const each of this.holds) {
        if (each.depth > index)
          each.depth = index
      }
      return []
    }
    // ROLLBACK TO keeps the savepoint itself.
    this.names.length = index + 1
    const released = this.holds.filter(each => each.depth > index)
    this.holds = this.holds.filter(each => each.depth <= index)
    return released.map(each => each.hold)
  }

  /** Savepoint statements ran that were not read: ROLLBACK TO and RELEASE release nothing until the transaction ends. */
  forget() {
    this.lost = true
  }

  /** The transaction ended; its locks end with it. */
  clear(): Hold[] {
    const released = this.holds.map(each => each.hold)
    this.names = []
    this.holds = []
    this.lost = false
    return released
  }
}
