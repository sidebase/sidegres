import { z } from 'zod'
import { findInChain, SidegresError } from '../errors.ts'

// Light on imports: CLI status renders the note without loading the engine.

const sqlState = z.object({
  code: z.string(),
})

/** undefined_table, undefined_column, undefined_function, undefined_object, invalid_schema_name. */
const UNDEFINED_OBJECT = new Set([
  '42P01',
  '42703',
  '42883',
  '42704',
  '3F000',
])

/** An undefined-object SQLSTATE on `error`, its causes or aggregated errors: what a migration that renamed or dropped things leaves. */
export function hasUndefinedObject(error: unknown): boolean {
  return findInChain(error, (value) => {
    const parsed = sqlState.safeParse(value)
    return parsed.success && UNDEFINED_OBJECT.has(parsed.data.code)
  }) !== null
}

/** The seed result's note when `after` changed the schema. */
export const SCHEMA_CHANGED_NOTE = 'changed the schema (refresh/verify of this release may fail)'

export const SCHEMA_CHANGED_ADVICE = 'The release is older than your migrations: `after` changed the schema the release\'s SQL expects. Use a newer release.'

/**
 * `SEED_SCHEMA_CHANGED`: release SQL failed on a schema `after` changed. `lead`: the message up to the SQL error; `data`:
 * what happened to the data (`The data is unchanged.`), or empty.
 */
export function schemaChangedError(lead: string, cause: unknown, data: string, details: Record<string, unknown>): SidegresError {
  const said = data === ''
    ? ''
    : ` ${data}`
  return new SidegresError('SEED_SCHEMA_CHANGED', `${lead}: ${cause instanceof Error
    ? cause.message
    : String(cause)}.${said} ${SCHEMA_CHANGED_ADVICE}`, {
    cause,
    details,
  })
}
