import type { Snapshot } from '../../home/index.ts'
import type { TransferIo } from '../transfer.ts'
import { SidegresError } from '../../errors.ts'
import { findDamagedSnapshots, listSnapshots } from '../../home/index.ts'
import { snapshotDeleteResultSchema, snapshotListSchema, transferResultSchema } from '../../transfer/index.ts'
import { hasPortAddress, withServerOrOffline } from '../runner.ts'
import { resolveTarget } from '../target.ts'
import { callTransfer, confirmSnapshot, defaultTransferIo, showTarget, withTransferTarget } from '../transfer.ts'
import { renderResult, renderSnapshotList } from '../ui/progress.ts'

function snapshotName(args: Record<string, unknown>, usage: string) {
  if (typeof args.name !== 'string' || args.name === '') {
    throw new SidegresError('USAGE', `Usage: sidegres snapshot ${usage}`)
  }
  return args.name
}

export async function snapshotSaveRun(args: Record<string, unknown>, io: TransferIo = defaultTransferIo) {
  const name = snapshotName(args, 'save <name>')
  const force = args.force === true
  const result = await callTransfer(args, {
    method: 'snapshot.save',
    params: { name, force },
    schema: transferResultSchema,
    offline: (transfer, options) => transfer.snapshotSave(name, { ...options, force }),
    requireData: true,
    showDestination: force,
  }, io)
  io.stdout.write(`${renderResult(result).join('\n')}\n`)
}

/** Reads the snapshot files directly unless a server holds the home (an in-memory one is only reachable over control). */
export async function snapshotListRun(args: Record<string, unknown>, io: TransferIo = defaultTransferIo) {
  const target = await resolveTarget(args, undefined, io.cwd)
  const fromFiles = () => listSnapshots(target.homeDir)
  let snapshots: Snapshot[]
  try {
    snapshots = await withServerOrOffline(target, {
      online: async server => snapshotListSchema.parse(await server.call('snapshot.list')),
      offline: fromFiles,
      busy: fromFiles,
    })
  }
  catch (error) {
    if (!(error instanceof SidegresError) || error.code !== 'NOT_RUNNING' || hasPortAddress(target)) {
      throw error
    }
    snapshots = await fromFiles()
  }
  io.stdout.write(args.json === true
    ? `${JSON.stringify(snapshots, null, 2)}\n`
    : `${renderSnapshotList(snapshots).join('\n')}\n`)
  for (const path of await findDamagedSnapshots(target.homeDir).catch(() => [])) {
    io.stderr.write(`warning: ${path} is damaged or not snapshot metadata and is not listed; remove it or save the snapshot again\n`)
  }
}

export async function snapshotRestoreRun(args: Record<string, unknown>, io: TransferIo = defaultTransferIo) {
  const name = snapshotName(args, 'restore <name>')
  const yes = args.yes === true
  await withTransferTarget(args, {}, io, async (target) => {
    const guard = await confirmSnapshot(io, target, name, { yes, action: 'snapshot restore' })
    if (guard === null) {
      io.stdout.write('cancelled\n')
      io.setExitCode(1)
      return
    }
    if (yes) {
      showTarget(io, target.destination)
    }
    const result = await target.run({
      method: 'snapshot.restore',
      params: { name, ...guard },
      schema: transferResultSchema,
      offline: (transfer, options) => transfer.snapshotRestore(name, {
        ...options,
        ...guard,
      }),
    })
    io.stdout.write(`${renderResult(result).join('\n')}\n`)
  })
}

export async function snapshotDeleteRun(args: Record<string, unknown>, io: TransferIo = defaultTransferIo) {
  const name = snapshotName(args, 'delete <name>')
  await callTransfer(args, {
    method: 'snapshot.delete',
    params: { name },
    schema: snapshotDeleteResultSchema,
    showDestination: true,
    offline: async (transfer, options) => {
      await transfer.snapshotDelete(name, options)
      return { deleted: name }
    },
  }, io)
  io.stdout.write(`deleted snapshot ${name}\n`)
}
