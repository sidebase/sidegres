import type { CaptureState } from '../../home/index.ts'
import type { TransferIo } from '../transfer.ts'
import { resolve } from 'pathe'
import { SidegresError } from '../../errors.ts'
import { captureStateSchema, readCaptureState } from '../../home/index.ts'
import { captureStatusResultSchema, defaultDeltaFile, transferResultSchema } from '../../transfer/index.ts'
import { hasPortAddress, withServerOrOffline } from '../runner.ts'
import { resolveTarget } from '../target.ts'
import { callTransfer, defaultTransferIo } from '../transfer.ts'
import { renderCaptureState } from '../ui/info.ts'
import { renderResult } from '../ui/progress.ts'

export async function captureStartRun(args: Record<string, unknown>, io: TransferIo = defaultTransferIo) {
  const restart = args.restart === true
  const state = await callTransfer(args, {
    method: 'capture.start',
    params: { restart },
    schema: captureStateSchema,
    offline: (transfer, options) => transfer.captureStart({ ...options, restart }),
    requireData: true,
    showDestination: restart,
  }, io)
  io.stdout.write(`${renderCaptureState(state)}\n`)
}

export async function captureStopRun(args: Record<string, unknown>, io: TransferIo = defaultTransferIo, now: () => number = () => Date.now()) {
  const discard = args.discard === true
  const named = typeof args.file === 'string' && args.file !== ''
  if (discard && named) {
    throw new SidegresError('USAGE', '--discard writes no file; leave out the file name')
  }
  const params = discard
    ? { discard: true }
    : {
        file: resolve(io.cwd, named && typeof args.file === 'string'
          ? args.file
          : defaultDeltaFile(now())),
        ...(args.force === true
          ? { force: true }
          : {}),
      }
  const result = await callTransfer(args, {
    method: 'capture.stop',
    params,
    schema: transferResultSchema,
    offline: (transfer, options) => transfer.captureStop({
      ...params,
      ...options,
    }),
    requireData: true,
    showDestination: discard,
  }, io)
  io.stdout.write(discard
    ? 'capture discarded\n'
    : `${renderResult(result).join('\n')}\n`)
}

/** Reads capture state from disk unless a server holds the home. */
export async function captureStatusRun(args: Record<string, unknown>, io: TransferIo = defaultTransferIo) {
  const target = await resolveTarget(args, undefined, io.cwd)
  const fromFile = () => readCaptureState(target.homeDir, message => io.stderr.write(`warning: ${message}\n`))
  let state: CaptureState | null
  try {
    state = await withServerOrOffline(target, {
      online: async server => captureStatusResultSchema.parse(await server.call('capture.status')),
      offline: fromFile,
      busy: fromFile,
    })
  }
  catch (error) {
    if (!(error instanceof SidegresError) || error.code !== 'NOT_RUNNING' || hasPortAddress(target)) {
      throw error
    }
    state = await fromFile()
  }
  io.stdout.write(args.json === true
    ? `${JSON.stringify(state, null, 2)}\n`
    : `${renderCaptureState(state)}\n`)
}
