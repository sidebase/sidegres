import type { OperationOptions, TransferService } from '../../transfer/index.ts'
import type { TransferIo } from '../transfer.ts'
import { resolve } from 'pathe'
import { z } from 'zod'
import { SidegresError } from '../../errors.ts'
import { assertReadable, isDeltaFile, transferResultSchema } from '../../transfer/index.ts'
import { collectRepeated, parseSetFlags } from '../argv.ts'
import { defaultTransferIo, showTarget, withTransferTarget } from '../transfer.ts'
import { renderResult } from '../ui/progress.ts'

const onConflictSchema = z.enum(['error', 'update', 'skip']).optional()

function isArchive(file: string) {
  const lower = file.toLowerCase()
  return lower.endsWith('.tgz') || lower.endsWith('.tar.gz')
}

/** `--replace` or `--merge`; neither: merge for a delta, else asked on a terminal, `USAGE` otherwise. `null` = cancelled. */
export async function chooseMode(args: Record<string, unknown>, file: string, io: TransferIo, destination = 'the database'): Promise<'replace' | 'merge' | null> {
  if (args.replace === true && args.merge === true) {
    throw new SidegresError('USAGE', '--replace and --merge exclude each other')
  }
  if (args.replace === true) {
    return 'replace'
  }
  if (args.merge === true) {
    return 'merge'
  }
  if (await isDeltaFile(file).catch(() => false)) {
    return 'merge'
  }
  if (!io.interactive) {
    throw new SidegresError('USAGE', 'Pass --replace or --merge (no terminal to ask)')
  }
  if (isArchive(file)) {
    const answer = await io.ask(`Replace ${destination} with ${file}? Connected clients are disconnected. [y/N] `)
    return /^y(?:es)?$/i.test(answer)
      ? 'replace'
      : null
  }
  const answer = (await io.ask(`Import ${file} into ${destination}? [r]eplace or [m]erge `)).toLowerCase()
  return answer === 'r' || answer === 'replace'
    ? 'replace'
    : answer === 'm' || answer === 'merge'
      ? 'merge'
      : null
}

export async function importCommandRun(args: Record<string, unknown>, rawArgs: readonly string[] = [], io: TransferIo = defaultTransferIo) {
  if (typeof args.file !== 'string' || args.file === '') {
    throw new SidegresError('USAGE', 'Usage: sidegres import <file> --replace|--merge')
  }
  const setValues = collectRepeated(rawArgs, 'set')
  const settings = setValues.length === 0
    ? undefined
    : parseSetFlags(setValues)
  const onConflict = onConflictSchema.safeParse(args['on-conflict'])
  if (!onConflict.success) {
    throw new SidegresError('USAGE', '--on-conflict must be error, update or skip')
  }
  const file = resolve(io.cwd, args.file)
  if (args.merge === true && isArchive(file)) {
    throw new SidegresError('USAGE', '--merge is unavailable for .tgz archives; use --replace')
  }
  await assertReadable(file)
  // Only an explicit location may create a database offline: otherwise a server started with --memory (invisible without
  // --port) would get nothing while a new database appears in the default home.
  const explicitLocation = args.dir !== undefined || args['data-dir'] !== undefined
  await withTransferTarget(args, { createHome: explicitLocation, requireData: !explicitLocation }, io, async ({ destination, run, runWithHint }) => {
    const mode = await chooseMode(args, file, io, destination)
    if (mode === null) {
      io.stdout.write('cancelled\n')
      io.setExitCode(1)
      return
    }
    if (mode === 'replace' && args.replace === true) {
      showTarget(io, destination)
    }
    const params = {
      file,
      mode,
      ...(onConflict.data === undefined
        ? {}
        : { onConflict: onConflict.data }),
      ...(args.baseline === false
        ? { noBaseline: true }
        : {}),
      ...(args.strict === true
        ? { strict: true }
        : {}),
    }
    const offline = (transfer: TransferService, options: OperationOptions) => transfer.import({
      ...params,
      ...(settings === undefined
        ? {}
        : { settings }),
      ...options,
    })
    const result = settings === undefined
      ? await run({
          method: 'import',
          params,
          schema: transferResultSchema,
          offline,
        })
      : await runWithHint({
          method: 'importWithSettings',
          params: { ...params, settings },
          schema: transferResultSchema,
          offline,
        })
    io.stdout.write(`${renderResult(result).join('\n')}\n`)
  }).catch((error: unknown) => {
    if (error instanceof SidegresError && error.code === 'NOT_RUNNING' && !explicitLocation && args.port === undefined) {
      throw new SidegresError('NOT_RUNNING', `${error.message}. For a server started with --memory, pass the --port it printed; to import into a new database without a server, pass --dir.`, {
        details: error.details,
        cause: error,
      })
    }
    throw error
  })
}
