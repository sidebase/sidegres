import type { Token } from './sessionSettings.ts'
import { Buffer } from 'node:buffer'
import { quoteIdent, truncateIdentifier } from '../sql/identifiers.ts'
import { tokenStream } from './sessionSettings.ts'

/**
 * SQL-level objects a connection leaves in the shared PGlite session: prepared statements (`PREPARE`), `WITH HOLD`
 * cursors and temporary relations. They are removed when the connection closes, so a later connection can reuse the names
 * (pg_dump prepares `getColumnACLs` on every run).
 */

export interface ObjectEffects {
  prepare: string[]
  deallocate: string[]
  holdCursors: string[]
  close: string[]
  /** May create temporary relations (`TEMP`, `TEMPORARY`, `pg_temp`). */
  temp: boolean
}

/** An identifier as Postgres stores it: folded to lower case unless quoted, cut to 63 bytes. */
function identifier(token: Token | undefined) {
  return token?.kind === 'quoted' || token?.kind === 'word'
    ? truncateIdentifier(token.text)
    : null
}

/** Whether `token` is the keyword `word`: unquoted (`"all"` is a name). */
function isKeyword(token: Token | undefined, word: string) {
  return token?.kind === 'word' && token.text === word
}

/** What one statement does, from its first three tokens and two flags. */
function addStatement(effects: ObjectEffects, head: readonly Token[], hold: boolean) {
  const [first, second, third] = head
  if (isKeyword(first, 'prepare') && !isKeyword(second, 'transaction')) {
    const name = identifier(second)
    if (name !== null)
      effects.prepare.push(name)
  }
  else if (isKeyword(first, 'deallocate')) {
    const target = isKeyword(second, 'prepare')
      ? third
      : second
    const name = identifier(target)
    if (name !== null && !isKeyword(target, 'all'))
      effects.deallocate.push(name)
  }
  else if (isKeyword(first, 'declare')) {
    const name = identifier(second)
    if (name !== null && hold)
      effects.holdCursors.push(name)
  }
  else if (isKeyword(first, 'close')) {
    const name = identifier(second)
    if (name !== null && !isKeyword(second, 'all'))
      effects.close.push(name)
  }
}

/**
 * `null`: not tracked. A message starting with `SET TRANSACTION` must come first in its transaction: the catalog read
 * before it would take the snapshot, and Postgres then refuses the isolation level (25001). Streams the tokens: a huge
 * statement keeps only its head.
 */
export function objectEffects(sql: string): ObjectEffects | null {
  const effects: ObjectEffects = {
    prepare: [],
    deallocate: [],
    holdCursors: [],
    close: [],
    temp: false,
  }
  let head: Token[] = []
  let hold = false
  let previous: Token | null = null
  let first = true
  for (const token of tokenStream(sql)) {
    if (token.kind === 'other' && token.text === ';') {
      if (head.length > 0) {
        addStatement(effects, head, hold)
        first = false
      }
      head = []
      hold = false
      previous = null
      continue
    }
    if (head.length < 3) {
      head.push(token)
      if (first && head.length === 2) {
        if (isKeyword(head[0], 'set') && isKeyword(token, 'transaction'))
          return null
        first = false
      }
    }
    if (token.kind === 'word' && (token.text === 'temp' || token.text === 'temporary' || token.text === 'pg_temp'))
      effects.temp = true
    if (isKeyword(previous ?? undefined, 'with') && isKeyword(token, 'hold'))
      hold = true
    previous = token
  }
  if (head.length > 0)
    addStatement(effects, head, hold)
  return effects
}

function textArray(names: Iterable<string>) {
  const items = [...names].map(name => `"${name.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`)
  return `pg_catalog.convert_from(pg_catalog.decode('${Buffer.from(`{${items.join(',')}}`, 'utf8').toString('hex')}', 'hex'), 'UTF8')::text[]`
}

/** Hex-encoded names of `names` that exist as prepared statements (`prepared`) or cursors. */
export function existingSql(kind: 'prepared' | 'cursor', names: Iterable<string>) {
  const view = kind === 'prepared'
    ? 'pg_catalog.pg_prepared_statements'
    : 'pg_catalog.pg_cursors'
  return `SELECT pg_catalog.encode(pg_catalog.convert_to(name, 'UTF8'), 'hex'), '' FROM ${view} WHERE name = ANY (${textArray(names)})`
}

/** Temporary relations of this session (those that can be dropped by themselves). */
export const TEMP_RELATIONS_SQL = `SELECT pg_catalog.encode(pg_catalog.convert_to(c.oid::text, 'UTF8'), 'hex'), '' FROM pg_catalog.pg_class c WHERE c.relnamespace = pg_catalog.pg_my_temp_schema() AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')`

/** Removes the objects that still exist; one statement, safe to run when some are gone already. */
export function cleanupSql(objects: { prepared: Iterable<string>, cursors: Iterable<string>, tempOids: Iterable<string> }) {
  const parts: string[] = []
  for (const name of objects.prepared)
    parts.push(`DEALLOCATE ${quoteIdent(name)}`)
  for (const name of objects.cursors)
    parts.push(`CLOSE ${quoteIdent(name)}`)
  const oids = [...objects.tempOids].filter(oid => /^\d+$/.test(oid))
  if (oids.length > 0) {
    parts.push(`DO $sidegres$ DECLARE r record; BEGIN FOR r IN SELECT c.relname, c.relkind FROM pg_catalog.pg_class c WHERE c.oid = ANY ('{${oids.join(',')}}'::oid[]) AND c.relnamespace = pg_catalog.pg_my_temp_schema() LOOP EXECUTE pg_catalog.format(CASE r.relkind WHEN 'v' THEN 'DROP VIEW IF EXISTS pg_temp.%I CASCADE' WHEN 'm' THEN 'DROP MATERIALIZED VIEW IF EXISTS pg_temp.%I CASCADE' WHEN 'S' THEN 'DROP SEQUENCE IF EXISTS pg_temp.%I CASCADE' WHEN 'f' THEN 'DROP FOREIGN TABLE IF EXISTS pg_temp.%I CASCADE' ELSE 'DROP TABLE IF EXISTS pg_temp.%I CASCADE' END, r.relname); END LOOP; END $sidegres$`)
  }
  return parts
}
