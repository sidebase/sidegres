import type { FrontendMessage } from '../protocol/index.ts'
import { escapeControl } from '../logger.ts'
import { BackendMessageType, FrontendMessageType, hasBackendMessage, TARGET_STATEMENT } from '../protocol/index.ts'
import { sqlTokens } from './sqlTokens.ts'

const MAX_QUERY_LOG_LENGTH = 100

/** `text` cut to `length` code units, not inside a surrogate pair or a `\uXXXX` escape. */
function cutAt(text: string, length: number) {
  let cut = text.slice(0, length)
  if (/[\uD800-\uDBFF]$/.test(cut))
    cut = cut.slice(0, -1)
  return cut.replace(/\\u[0-9a-f]{0,3}$/, '')
}

const MAX_TRACKED = 1000

const REDACTED = `'…'`

/**
 * Comments and quoted identifiers stay, string literals (`'…'`, `E'…'`, `$tag$…$tag$`) become `'…'`, numeric constants `?` (like pg_stat_statements). Fails closed: an
 * unterminated quote or comment, or a `$` that is neither a parameter, part of an identifier nor a dollar-quote tag,
 * hides the rest.
 */
export function redactLiterals(sql: string): string {
  let out = ''
  for (const token of sqlTokens(sql)) {
    if (token.kind === 'literal')
      out += REDACTED
    else if (token.kind === 'number')
      out += '?'
    else if (token.kind !== 'unterminated')
      out += token.text
    else if (token.of === 'comment')
      return `${out}/*…`
    else if (token.of === 'identifier')
      return `${out}"…`
    else
      return `${out}${REDACTED}`
  }
  return out
}

/** One line: string literals redacted, whitespace collapsed, control characters escaped, cut with `…`. */
export function shortSql(sql: string) {
  // Only the start can show: a huge statement is not scanned whole.
  const start = sql.trimStart()
  const scanned = cutAt(start, MAX_QUERY_LOG_LENGTH * 4)
  const text = escapeControl(redactLiterals(scanned).replace(/\s+/g, ' ').trim())
  if (text.length > MAX_QUERY_LOG_LENGTH)
    return `${cutAt(text, MAX_QUERY_LOG_LENGTH - 1)}…`
  // Cut before the scan: mostly whitespace, but more followed.
  return scanned.length < start.length
    ? `${cutAt(text, MAX_QUERY_LOG_LENGTH - 1)}…`
    : text
}

/** What `DEALLOCATE [PREPARE] name | ALL` drops; names fold like Postgres identifiers (unquoted: lower case). */
function deallocated(sql: string): { all: true } | { name: string } | undefined {
  const match = /^\s*deallocate\s+(?:prepare\s+)?(?:"((?:[^"]|"")*)"|([^\s";]+))\s*(?:;\s*)?$/i.exec(sql)
  if (match === null)
    return undefined
  const [, quoted, bare = ''] = match
  if (quoted !== undefined) {
    return {
      name: quoted.replace(/""/g, '"'),
    }
  }
  return bare.toLowerCase() === 'all'
    ? { all: true }
    : {
        name: bare.toLowerCase(),
      }
}

export function connectLine(applicationName: string, database: 'main' | 'shadow') {
  return [
    'connected',
    ...(applicationName === ''
      ? []
      : [
          escapeControl(applicationName),
        ]),
    database,
  ].join(' · ')
}

/** `summary`: a `shortSql` result, as `QueryTracker.observe` returns it. */
export function queryLine(summary: string, durationMs: number) {
  return `${Math.round(durationMs)}ms ${summary}`
}

/** Logged for an Execute whose SQL summary was dropped to stay within `MAX_TRACKED`. */
export const EVICTED_SUMMARY = '<statement evicted>'

/** Keeps at most `MAX_TRACKED` entries: the oldest goes first. Returns the key it dropped. */
function remember<T>(map: Map<string, T>, key: string, value: T): string | undefined {
  map.delete(key)
  map.set(key, value)
  if (map.size > MAX_TRACKED) {
    const oldest = map.keys().next()
    if (oldest.done !== true) {
      map.delete(oldest.value)
      return oldest.value
    }
  }
  return undefined
}

/** Knows the SQL behind each prepared statement and portal, so an Execute can be logged as its query; only `shortSql` summaries. */
export class QueryTracker {
  private readonly statements = new Map<string, string>()
  private readonly portals = new Map<string, string>()
  /** Names whose summary was dropped to stay within `MAX_TRACKED`: their Execute logs `EVICTED_SUMMARY`. */
  private readonly evictedStatements = new Map<string, true>()
  private readonly evictedPortals = new Map<string, true>()

  /** The `shortSql` of what `msg` runs: a simple query or an Execute; `undefined` for Parse, Bind, Describe and the rest. Effects wait for `completed`. */
  observe(msg: FrontendMessage): string | undefined {
    switch (msg.type) {
      case FrontendMessageType.Query:
        return shortSql(msg.sql)
      case FrontendMessageType.Close:
        if (msg.target === TARGET_STATEMENT) {
          this.forgetStatement(msg.name)
        }
        else {
          this.portals.delete(msg.name)
          this.evictedPortals.delete(msg.name)
        }
        return undefined
      case FrontendMessageType.Execute:
        return this.portals.get(msg.portal) ?? (this.evictedPortals.has(msg.portal)
          ? EVICTED_SUMMARY
          : undefined)
      default:
        return undefined
    }
  }

  /** Parse, Bind, `DISCARD ALL` and `DEALLOCATE` count once the backend accepted them; a rejected one changes nothing. */
  completed(msg: FrontendMessage, response: Uint8Array) {
    if (msg.type === FrontendMessageType.Query && !hasBackendMessage(response, BackendMessageType.ErrorResponse)) {
      if (/^\s*discard\s+all\s*(?:;\s*)?$/i.test(msg.sql)) {
        this.forgetStatements()
        this.transactionEnded()
        return
      }
      const dropped = deallocated(msg.sql)
      if (dropped !== undefined && 'all' in dropped)
        this.forgetStatements()
      else if (dropped !== undefined)
        this.forgetStatement(dropped.name)
    }
    else if (msg.type === FrontendMessageType.Parse && hasBackendMessage(response, BackendMessageType.ParseComplete)) {
      this.evictedStatements.delete(msg.statement)
      const evicted = remember(this.statements, msg.statement, shortSql(msg.sql))
      if (evicted !== undefined)
        remember(this.evictedStatements, evicted, true)
    }
    else if (msg.type === FrontendMessageType.Bind && hasBackendMessage(response, BackendMessageType.BindComplete)) {
      this.evictedPortals.delete(msg.portal)
      const sql = this.statements.get(msg.statement)
        ?? (this.evictedStatements.has(msg.statement)
          ? EVICTED_SUMMARY
          : undefined)
      if (sql === undefined) {
        this.portals.delete(msg.portal)
        return
      }
      const evicted = remember(this.portals, msg.portal, sql)
      if (evicted !== undefined)
        remember(this.evictedPortals, evicted, true)
    }
  }

  private forgetStatement(name: string) {
    this.statements.delete(name)
    this.evictedStatements.delete(name)
  }

  private forgetStatements() {
    this.statements.clear()
    this.evictedStatements.clear()
  }

  transactionEnded() {
    this.portals.clear()
    this.evictedPortals.clear()
  }
}
