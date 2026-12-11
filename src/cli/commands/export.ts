import type { TransferIo } from '../transfer.ts'
import { resolve } from 'pathe'
import { z } from 'zod'
import { SidegresError } from '../../errors.ts'
import { looksLikeArchivePath, transferResultSchema } from '../../transfer/index.ts'
import { callTransfer, defaultTransferIo } from '../transfer.ts'
import { renderResult } from '../ui/progress.ts'

const formatSchema = z.enum(['sql', 'tgz']).optional()

export async function exportCommandRun(args: Record<string, unknown>, io: TransferIo = defaultTransferIo) {
  if (typeof args.file !== 'string' || args.file === '') {
    throw new SidegresError('USAGE', 'Usage: sidegres export <file>')
  }
  const format = formatSchema.safeParse(args.format)
  if (!format.success) {
    throw new SidegresError('USAGE', '--format must be sql or tgz')
  }
  const params = {
    file: resolve(io.cwd, args.file),
    ...(format.data === undefined
      ? {}
      : { format: format.data }),
    ...(args['only-structure'] === true
      ? { onlyStructure: true }
      : {}),
    ...(args['only-data'] === true
      ? { onlyData: true }
      : {}),
    ...(typeof args.since === 'string'
      ? {
          since: looksLikeArchivePath(args.since)
            ? resolve(io.cwd, args.since)
            : args.since,
        }
      : {}),
    ...(args.force === true
      ? { force: true }
      : {}),
  }
  const result = await callTransfer(args, {
    method: 'export',
    params,
    schema: transferResultSchema,
    offline: (transfer, options) => transfer.export({
      ...params,
      ...options,
    }),
    requireData: true,
  }, io)
  io.stdout.write(`${renderResult(result).join('\n')}\n`)
}
