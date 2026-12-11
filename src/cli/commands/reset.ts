import type { TransferIo } from '../transfer.ts'
import { transferResultSchema } from '../../transfer/index.ts'
import { confirm, confirmSnapshot, defaultTransferIo, showTarget, withTransferTarget } from '../transfer.ts'
import { renderResult } from '../ui/progress.ts'

export async function resetCommandRun(args: Record<string, unknown>, io: TransferIo = defaultTransferIo) {
  const to = typeof args.to === 'string'
    ? args.to
    : undefined
  const confirmation = { yes: args.yes === true, action: 'reset' }
  await withTransferTarget(args, {}, io, async (target) => {
    const { destination, run } = target
    const guard = to === undefined
      ? undefined
      : await confirmSnapshot(io, target, to, confirmation)
    if (guard === null || (to === undefined && !await confirm(io, `Delete all data in ${destination}?`, confirmation))) {
      io.stdout.write('cancelled\n')
      io.setExitCode(1)
      return
    }
    if (confirmation.yes) {
      showTarget(io, destination)
    }
    const params = to === undefined
      ? {}
      : { to, ...guard }
    const result = await run({
      method: 'reset',
      params,
      schema: transferResultSchema,
      offline: (transfer, options) => transfer.reset({
        ...params,
        ...options,
      }),
    })
    io.stdout.write(`${renderResult(result).join('\n')}\n`)
  })
}
