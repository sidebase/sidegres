import type { PGlite } from '@electric-sql/pglite'
import { writeFile } from 'node:fs/promises'
import process from 'node:process'
import { join } from 'pathe'
import { z } from 'zod'
import { silentLogger } from '../../../src/logger.ts'
import { applyDelta, compareDatabases, deltaExclusions, renderDelta } from '../../../src/transfer/index.ts'

export const HEADER = {
  baseline: '@capture 2026-11-27T10:00:00.000Z',
  createdAt: '2026-11-27T10:12:31.000Z',
}

const context = {
  signal: new AbortController().signal,
  progress: () => {},
  checkAborted: () => {},
  elapsedMs: () => 0,
}

/** mulberry32: small seeded generator, no dependency. */
export function random(seed: number) {
  let state = seed >>> 0
  function next() {
    state = (state + 0x6D2B79F5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T>(items: readonly T[]): T | undefined => items[Math.floor(next() * items.length)],
    chance: (probability: number) => next() < probability,
  }
}

export type Random = ReturnType<typeof random>

export function envInt(name: string, fallback: number) {
  const value = Number.parseInt(process.env[name] ?? '', 10)
  return Number.isFinite(value) && value > 0
    ? value
    : fallback
}

export type RunQuery = (sql: string) => Promise<unknown[]>

const nameRows = z.array(z.object({
  name: z.string(),
}))
const valueRows = z.array(z.object({
  v: z.string().nullable(),
}))

export function pgliteRunner(db: PGlite): RunQuery {
  return async sql => (await db.query(sql)).rows
}

/**
 * Per table of `schema` `md5(string_agg(md5(t::text), '' ORDER BY md5(t::text)))`, plus every sequence's state;
 * keyed without the schema so a PGlite and a Postgres copy compare equal.
 */
export async function fingerprintData(db: PGlite | RunQuery, schema = 'public') {
  const run = typeof db === 'function'
    ? db
    : pgliteRunner(db)
  const literal = `'${schema.replaceAll('\'', '\'\'')}'`
  const result: Record<string, string | null> = {}
  const tables = nameRows.parse(await run(`SELECT tablename AS name FROM pg_tables WHERE schemaname = ${literal} ORDER BY 1`))
  for (const { name } of tables) {
    const rows = valueRows.parse(await run(`SELECT md5(string_agg(md5(t::text), '' ORDER BY md5(t::text))) AS v FROM ${quoted(schema)}.${quoted(name)} t`))
    result[name] = rows[0]?.v ?? null
  }
  const sequences = nameRows.parse(await run(`SELECT sequencename AS name FROM pg_sequences WHERE schemaname = ${literal} ORDER BY 1`))
  for (const { name } of sequences) {
    const rows = valueRows.parse(await run(`SELECT last_value::text || ':' || is_called::text AS v FROM ${quoted(schema)}.${quoted(name)}`))
    result[`sequence ${name}`] = rows[0]?.v ?? null
  }
  return result
}

function quoted(identifier: string) {
  return `"${identifier.replaceAll('"', '""')}"`
}

export async function deltaText(baseline: PGlite, current: PGlite) {
  const plan = await compareDatabases(baseline, current, {
    excluded: deltaExclusions(),
    logger: silentLogger,
  })
  let text = ''
  await renderDelta({
    plan,
    current,
    header: HEADER,
    write: async (chunk) => {
      text += chunk
    },
  })
  return text
}

/** Writes the delta, applies it to `receiver` and returns the file text. */
export async function applyTo(receiver: PGlite, text: string, dir: string) {
  const file = join(dir, `delta-${Math.random().toString(36).slice(2)}.sql`)
  await writeFile(file, text)
  await applyDelta(receiver, file, {
    context,
    logger: silentLogger,
    excluded: deltaExclusions(),
  })
  return file
}
