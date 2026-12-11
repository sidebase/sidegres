import type { SeedStatus } from '../../seed/index.ts'
import type { TransferIo } from '../transfer.ts'
import { z } from 'zod'
import { SidegresError } from '../../errors.ts'
import { describeLiveData } from '../../seed/consent.ts'
import { notConfigured, notSeededStatus, pruneSeedCache, seedCacheUsage, seedConfirmInfoSchema, seedResultSchema, seedStatusSchema, seedVerifyResultSchema } from '../../seed/index.ts'
import { CONFIG_CHANGED_WARNING } from '../../seedHandlers.ts'
import { collectRepeated, parseSetFlags } from '../argv.ts'
import { hasPortAddress } from '../runner.ts'
import { resolveTarget } from '../target.ts'
import { confirm, defaultTransferIo, showTarget, withTransferTarget } from '../transfer.ts'
import { escapeControl } from '../ui/format.ts'
import { formatBytes } from '../ui/progress.ts'
import { formatTimestamp, keptAs, renderSeedResult, renderSeedStatus, renderSeedVerify } from '../ui/seed.ts'

// Older servers send only the counts.
const dataPresentSchema = seedConfirmInfoSchema.partial({ label: true, version: true, memory: true })

/** `--set key=value`; `--set key=` unsets the param (`null`). */
export function seedSetParams(rawArgs: readonly string[]): Record<string, string | null> | undefined {
  const values = collectRepeated(rawArgs, 'set')
  if (values.length === 0)
    return undefined
  try {
    return Object.fromEntries(Object.entries(parseSetFlags(values)).map(([key, value]) => [
      key,
      value === ''
        ? null
        : value,
    ]))
  }
  catch (error) {
    if (error instanceof SidegresError && error.code === 'USAGE')
      throw new SidegresError('SEED_PARAM_INVALID', error.message, { cause: error })
    throw error
  }
}

function print(io: TransferIo, json: boolean, value: unknown, lines: () => string[]) {
  io.stdout.write(json
    ? `${JSON.stringify(value, null, 2)}\n`
    : `${lines().join('\n')}\n`)
}

function cancelled(io: TransferIo) {
  io.stdout.write('cancelled\n')
  io.setExitCode(1)
}

const versionMismatchSchema = z.object({
  expected: z.string(),
  resolved: z.string(),
})

/** A mismatch on the confirmation resend means the source changed while the prompt was open. */
function changedWhileWaiting(error: unknown): unknown {
  if (!(error instanceof SidegresError) || error.code !== 'SEED_VERSION_MISMATCH')
    return error
  const versions = versionMismatchSchema.safeParse(error.details)
  const change = versions.success
    ? ` (${versions.data.expected} → ${versions.data.resolved || 'no version'})`
    : ''
  return new SidegresError('SEED_VERSION_MISMATCH', `the seed changed while waiting for confirmation${change}; run sidegres seed again`, {
    cause: error,
    details: error.details,
  })
}

/** `seed run` question after `SEED_DATA_PRESENT`. */
export function seedReplaceQuestion(destination: string, details: unknown): string {
  const info = dataPresentSchema.safeParse(details)
  const contents = info.success
    ? describeLiveData(info.data)
    : 'data'
  const source = info.success && info.data.label !== undefined
    ? ` with ${escapeControl(info.data.label)}${info.data.version === undefined || info.data.version === ''
      ? ''
      : ` ${escapeControl(info.data.version)}`}`
    : ''
  const kept = info.success && info.data.memory === true
    ? keptAs(true)
    : 'The current data is kept as @pre-seed (sidegres seed undo).'
  return `${destination} has ${contents}. Replace it${source}? ${kept} Connected clients are disconnected.`
}

export async function seedRunRun(args: Record<string, unknown>, rawArgs: readonly string[] = [], io: TransferIo = defaultTransferIo) {
  const params = seedSetParams(rawArgs)
  if (args.tag === '')
    throw new SidegresError('USAGE', '--tag needs a release tag')
  const tag = typeof args.tag === 'string'
    ? args.tag
    : undefined
  const verify = args.verify === false
    ? false
    : undefined
  const yes = args.yes === true
  // A terminal can ask after the refusal and name the resolved version; without one it is refused before any download.
  const confirmLater = io.interactive
    ? { confirmLater: true }
    : {}
  await withTransferTarget(args, { createHome: true }, io, async (target) => {
    if (yes)
      showTarget(io, target.destination)
    function run(confirmed: boolean, expectVersion?: string) {
      return target.runSeed({
        method: 'seed.run',
        params: {
          confirmed,
          ...confirmLater,
          ...(tag === undefined
            ? {}
            : { version: tag }),
          ...(expectVersion === undefined
            ? {}
            : { expectVersion }),
          ...(params === undefined
            ? {}
            : { params }),
          ...(verify === undefined
            ? {}
            : { verify }),
        },
        schema: seedResultSchema,
        offline: (seed, options) => seed.run({
          ...options,
          confirm: confirmed,
          ...confirmLater,
          ...(tag === undefined
            ? {}
            : { version: tag }),
          ...(expectVersion === undefined
            ? {}
            : { expectVersion }),
          ...(params === undefined
            ? {}
            : { params }),
          ...(verify === undefined
            ? {}
            : { verify }),
        }),
      })
    }
    let result
    try {
      result = await run(yes)
    }
    catch (error) {
      if (!(error instanceof SidegresError) || error.code !== 'SEED_DATA_PRESENT')
        throw error
      const info = dataPresentSchema.safeParse(error.details)
      const question = seedReplaceQuestion(target.destination, error.details)
      if (!await confirm(io, question, { yes: false, action: 'seed' })) {
        cancelled(io)
        return
      }
      // The resend must seed the version that was approved.
      const approved = info.success
        ? info.data.version
        : undefined
      try {
        result = await run(true, approved)
      }
      catch (resendError) {
        throw changedWhileWaiting(resendError)
      }
    }
    print(io, args.json === true, result, () => renderSeedResult(result))
  })
}

export async function seedRefreshRun(args: Record<string, unknown>, rawArgs: readonly string[] = [], io: TransferIo = defaultTransferIo) {
  const params = seedSetParams(rawArgs)
  await withTransferTarget(args, { requireData: true }, io, async (target) => {
    const result = await target.runSeed({
      method: 'seed.refresh',
      params: params === undefined
        ? {}
        : { params },
      schema: seedResultSchema,
      offline: (seed, options) => seed.refresh({
        ...options,
        ...(params === undefined
          ? {}
          : { params }),
      }),
    })
    print(io, args.json === true, result, () => renderSeedResult(result))
  })
}

export async function seedResetRun(args: Record<string, unknown>, io: TransferIo = defaultTransferIo) {
  const yes = args.yes === true
  await withTransferTarget(args, { requireData: true }, io, async (target) => {
    let seededAt = ''
    if (!yes && io.interactive) {
      const status = await target.runSeed({
        method: 'seed.status',
        params: {},
        schema: seedStatusSchema,
        offline: (seed, options) => seed.status(options),
      })
      if (status.seeded === null)
        throw new SidegresError('SEED_NOT_SEEDED', 'The database has not been seeded yet')
      seededAt = ` from ${formatTimestamp(status.seeded.seededAt)}`
    }
    const question = `Reset ${target.destination} to the seeded state${seededAt}? Changes since then are lost. Connected clients are disconnected.`
    if (!await confirm(io, question, { yes, action: 'seed reset' })) {
      cancelled(io)
      return
    }
    if (yes)
      showTarget(io, target.destination)
    const result = await target.runSeed({
      method: 'seed.reset',
      params: {},
      schema: seedResultSchema,
      offline: (seed, options) => seed.reset(options),
    })
    print(io, args.json === true, result, () => renderSeedResult(result))
  })
}

export async function seedUndoRun(args: Record<string, unknown>, io: TransferIo = defaultTransferIo) {
  const yes = args.yes === true
  await withTransferTarget(args, { requireData: true }, io, async (target) => {
    const createdAt = !yes && io.interactive
      ? ` (${formatTimestamp((await target.inspectSnapshot('@pre-seed')).snapshot.createdAt)})`
      : ''
    const question = `Undo the last seed: replace ${target.destination} with @pre-seed${createdAt}? The seeded data and changes since are lost. Connected clients are disconnected.`
    if (!await confirm(io, question, { yes, action: 'seed undo' })) {
      cancelled(io)
      return
    }
    if (yes)
      showTarget(io, target.destination)
    const result = await target.runSeed({
      method: 'seed.undo',
      params: {},
      schema: seedResultSchema,
      offline: (seed, options) => seed.undo(options),
    })
    print(io, args.json === true, result, () => renderSeedResult(result))
  })
}

export async function seedVerifyRun(args: Record<string, unknown>, io: TransferIo = defaultTransferIo) {
  await withTransferTarget(args, { requireData: true }, io, async (target) => {
    const result = await target.runSeed({
      method: 'seed.verify',
      params: {},
      schema: seedVerifyResultSchema,
      offline: (seed, options) => seed.verify(options),
    })
    print(io, args.json === true, result, () => renderSeedVerify(result))
    if (result.failed.length > 0) {
      throw new SidegresError('SEED_VERIFY_FAILED', `Seed verify failed: ${result.failed.length} of ${result.total} checks failed (${result.failed.map(row => row.id).join(', ')})`, {
        details: result,
      })
    }
  })
}

/** Without a server and without data: the configured seed, not seeded (exit 0). */
async function statusWithoutData(args: Record<string, unknown>, io: TransferIo, error: SidegresError): Promise<SeedStatus> {
  const target = await resolveTarget(args, undefined, io.cwd)
  if (hasPortAddress(target))
    throw error
  const seed = target.offline.seed ?? null
  if (seed === null)
    throw notConfigured()
  return {
    ...notSeededStatus(seed),
    cache: await seedCacheUsage(),
  }
}

export async function seedStatusRun(args: Record<string, unknown>, io: TransferIo = defaultTransferIo) {
  let status: SeedStatus
  try {
    status = await withTransferTarget(args, { requireData: true }, io, target => target.runSeed({
      method: 'seed.status',
      params: {},
      schema: seedStatusSchema,
      offline: (seed, options) => seed.status(options),
    }))
  }
  catch (error) {
    if (!(error instanceof SidegresError) || error.code !== 'NOT_RUNNING')
      throw error
    status = await statusWithoutData(args, io, error)
  }
  if (status.configChangedSinceStart)
    io.stderr.write(`${CONFIG_CHANGED_WARNING}\n`)
  print(io, args.json === true, status, () => renderSeedStatus(status))
}

export async function seedPruneRun(args: Record<string, unknown>, io: TransferIo = defaultTransferIo) {
  const result = await pruneSeedCache({ all: args.all === true })
  print(io, args.json === true, result, () => [`pruned ${result.removedEntries} ${result.removedEntries === 1
    ? 'entry'
    : 'entries'} (${formatBytes(result.removedBytes)})`])
}
