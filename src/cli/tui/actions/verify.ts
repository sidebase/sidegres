import type { SeedVerifyResult } from '../../../seed/index.ts'
import type { ResultBlock } from '../result.ts'
import type { SeedActionContext } from './context.ts'
import { z } from 'zod'
import { SidegresError } from '../../../errors.ts'
import { hasUndefinedObject } from '../../../seed/schemaChange.ts'
import { escapeControl } from '../../ui/format.ts'
import { errorResultBlock } from '../result.ts'
import { withPhases } from './context.ts'

export const VERIFY_SCHEMA_HINT = 'verify is written for the release schema; migrations applied after the seed may have changed it. Seed again to verify on a fresh seed.'

const verifyPhase = z.object({
  phase: z.literal('verify'),
})

/** A schema error in verify (not failed checks, not a malformed result): on migrated data the release schema may be gone. */
export function isVerifySchemaError(error: unknown) {
  return error instanceof SidegresError && error.code === 'SEED_FAILED' && verifyPhase.safeParse(error.details).success && hasUndefinedObject(error.cause)
}

/** Seed checks on the live data. */
export async function runVerify(context: SeedActionContext): Promise<ResultBlock> {
  const { session, service, signal, summary } = context
  const started = Date.now()
  let result: SeedVerifyResult
  try {
    result = await withPhases(session, signal, (_phases, options) => service.verify(options))
  }
  catch (error) {
    if (summary.hasAfter !== true || !isVerifySchemaError(error))
      throw error
    return {
      ...errorResultBlock(error, 'Verify'),
      hint: VERIFY_SCHEMA_HINT,
    }
  }
  const durationMs = Date.now() - started
  if (result.failed.length === 0) {
    return {
      status: 'ok',
      title: `${result.total}/${result.total} checks passed`,
      durationMs,
      details: [],
    }
  }
  return {
    status: 'error',
    title: `Verify failed: ${result.failed.length} of ${result.total} checks failed`,
    durationMs,
    details: result.failed.map(row => ({
      label: `✗ ${escapeControl(row.id)}`,
      value: escapeControl(row.title),
    })),
  }
}
