import type { SqlLexeme } from './sqlTokens.ts'
import { truncateIdentifier } from '../sql/identifiers.ts'
import { readName } from './codeBodies.ts'
import { sqlLexemes } from './sqlTokens.ts'

export type ListenOp
  = | { kind: 'listen', channel: string }
    | { kind: 'unlisten', channel: string }
    | { kind: 'unlistenAll' }

/** One non-empty statement: its `LISTEN`/`UNLISTEN` effect and whether it is `ROLLBACK … TO` a savepoint. */
export interface ListenStatement {
  ops: ListenOp[]
  rollbackToSavepoint: boolean
}

function wordOf(lexeme: SqlLexeme | undefined) {
  return lexeme?.kind === 'word'
    ? lexeme.text.toLowerCase()
    : null
}

/**
 * The channel name at `index` as Postgres stores it: a word folded to lower case (ASCII only, as for UTF8), a quoted
 * name, or `U&"…"` decoded; cut to 63 bytes. `null` for anything else.
 */
function channelAt(lexemes: readonly SqlLexeme[], index: number): { channel: string | null, next: number } {
  const lexeme = lexemes[index]
  if (lexeme?.kind === 'word') {
    const unicode = readName(lexemes, index)
    if (unicode.next > index + 1) {
      return {
        channel: unicode.name === null
          ? null
          : truncateIdentifier(unicode.name),
        next: unicode.next,
      }
    }
    return {
      channel: truncateIdentifier(lexeme.text.replace(/[A-Z]+/g, upper => upper.toLowerCase())),
      next: index + 1,
    }
  }
  return lexeme?.kind === 'value' && !lexeme.literal
    ? {
        channel: truncateIdentifier(lexeme.text),
        next: index + 1,
      }
    : { channel: null, next: index + 1 }
}

/**
 * The non-empty statements of `sql` in order (each answered by one CommandComplete), with their `LISTEN`, `UNLISTEN`
 * and `DISCARD ALL`. Function bodies are literals and skipped. Stops at unreadable SQL.
 */
export function listenStatements(sql: string): ListenStatement[] {
  const lexemes: SqlLexeme[] = []
  for (const lexeme of sqlLexemes(sql)) {
    if (lexeme.kind === 'unreadable')
      break
    lexemes.push(lexeme)
  }
  const statements: ListenStatement[] = []
  let current: ListenStatement | null = null
  let command: 'listen' | 'unlisten' | 'discard' | null = null
  let rollback = false
  for (let index = 0; index < lexemes.length; index++) {
    const lexeme = lexemes[index]
    if (lexeme?.kind === 'end') {
      if (current !== null)
        statements.push(current)
      current = null
      command = null
      continue
    }
    const word = wordOf(lexeme)
    if (current === null) {
      current = { ops: [], rollbackToSavepoint: false }
      command = word === 'listen' || word === 'unlisten' || word === 'discard'
        ? word
        : null
      rollback = word === 'rollback'
      continue
    }
    if (rollback && word === 'to')
      current.rollbackToSavepoint = true
    if (command === null)
      continue
    if (command === 'discard') {
      if (word === 'all')
        current.ops.push({ kind: 'unlistenAll' })
    }
    else if (command === 'unlisten' && lexeme?.kind === 'punct' && lexeme.text === '*') {
      current.ops.push({ kind: 'unlistenAll' })
    }
    else {
      const { channel, next } = channelAt(lexemes, index)
      if (channel !== null)
        current.ops.push({ kind: command, channel })
      index = next - 1
    }
    command = null
  }
  return statements
}

/**
 * The channels each connection listens to in one shared PGlite session. PGlite listens once per channel for all of
 * them: an `UNLISTEN` by one connection ends the others' too, and nothing ends it when a connection goes away.
 */
export class ListenChannels {
  private readonly holders = new Map<string, Set<object>>()

  /** Whether some connection listens to `channel`. */
  known(channel: string) {
    return this.holders.has(channel)
  }

  listens(owner: object, channel: string) {
    return this.holders.get(channel)?.has(owner) ?? false
  }

  /** Applies `owner`'s statements; returns whether the session has to listen again to channels others still hold. */
  record(owner: object, ops: readonly ListenOp[]) {
    let relisten = false
    for (const op of ops) {
      if (op.kind === 'listen') {
        const holders = this.holders.get(op.channel) ?? new Set()
        holders.add(owner)
        this.holders.set(op.channel, holders)
      }
      else if (op.kind === 'unlisten') {
        relisten = this.drop(owner, op.channel) || relisten
      }
      else {
        for (const channel of [
          ...this.holders.keys(),
        ]) {
          relisten = this.drop(owner, channel) || relisten
        }
      }
    }
    return relisten
  }

  /** Every channel some connection listens to. */
  channels() {
    return [
      ...this.holders.keys(),
    ]
  }

  /** Forgets `owner`; returns its channels no other connection listens to. */
  release(owner: object) {
    const orphaned: string[] = []
    for (const [channel, holders] of this.holders) {
      if (holders.delete(owner) && holders.size === 0) {
        this.holders.delete(channel)
        orphaned.push(channel)
      }
    }
    return orphaned
  }

  /** Whether another connection still listens to `channel`. */
  private drop(owner: object, channel: string) {
    const holders = this.holders.get(channel)
    if (holders === undefined) {
      return false
    }
    holders.delete(owner)
    if (holders.size === 0) {
      this.holders.delete(channel)
      return false
    }
    return true
  }
}
