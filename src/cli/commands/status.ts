import type { ServerInfo } from '../../home/index.ts'
import type { StatusResult } from '../../index.ts'
import process from 'node:process'
import { statusResultSchema } from '../../control/index.ts'
import { SidegresError } from '../../errors.ts'
import { listSnapshots, readCaptureFile } from '../../home/index.ts'
import { hasPortAddress, withServerOrOffline } from '../runner.ts'
import { resolveTarget } from '../target.ts'
import { renderBusy, renderInfo } from '../ui/info.ts'

export type StatusReport
  = | StatusResult
    | { running: false, server?: ServerInfo & { uptimeMs: number }, capture: StatusResult['capture'], captureProblem?: string, snapshots: StatusResult['snapshots'] }

export interface StatusIo {
  stdout: { write: (chunk: string) => unknown }
  now: () => number
  setExitCode: (code: number) => void
}

const defaultIo: StatusIo = {
  stdout: process.stdout,
  now: () => Date.now(),
  setExitCode: (code) => {
    process.exitCode = code
  },
}

async function offlineCapture(homeDir: string): Promise<Pick<StatusResult, 'capture' | 'captureProblem'>> {
  const { state, problem } = await readCaptureFile(homeDir)
  return problem === null
    ? { capture: state }
    : { capture: null, captureProblem: problem }
}

/** Read straight from the home directory: needs no lock. */
async function snapshotSummaries(homeDir: string): Promise<StatusResult['snapshots']> {
  return (await listSnapshots(homeDir)).map(({ name, createdAt, sizeBytes }) => ({ name, createdAt, sizeBytes }))
}

/** Running server: its status over the control socket. Otherwise `running: false` (exit 1). */
export async function status(args: Record<string, unknown>, io: StatusIo = defaultIo) {
  const target = await resolveTarget(args)
  let busyHolder: ServerInfo | null = null
  let report: StatusReport
  let notRunning = ''
  try {
    report = await withServerOrOffline<StatusReport>(target, {
      online: async server => statusResultSchema.parse(await server.call('status')),
      busy: async (holder) => {
        busyHolder = holder
        return {
          running: false,
          server: {
            ...holder,
            uptimeMs: Math.max(0, io.now() - Date.parse(holder.startedAt)),
          },
          ...await offlineCapture(target.homeDir),
          snapshots: await snapshotSummaries(target.homeDir),
        }
      },
    })
  }
  catch (error) {
    if (!(error instanceof SidegresError) || error.code !== 'NOT_RUNNING') {
      throw error
    }
    notRunning = error.message
    report = hasPortAddress(target)
      ? { running: false, capture: null, snapshots: [] }
      : {
          running: false,
          ...await offlineCapture(target.homeDir),
          snapshots: await snapshotSummaries(target.homeDir),
        }
  }

  if (args.json === true) {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  }
  else if (report.running) {
    io.stdout.write(`${renderInfo(report, {
      now: io.now(),
    }).join('\n')}\n`)
  }
  else if (busyHolder !== null) {
    io.stdout.write(`${renderBusy(busyHolder, target.homeDir, io.now()).join('\n')}\n`)
  }
  else {
    io.stdout.write(`not running (${notRunning.charAt(0).toLowerCase()}${notRunning.slice(1)})\n`)
  }
  if (!report.running && args.json !== true && report.capture !== null) {
    io.stdout.write(`  capture    active since ${report.capture.startedAt}\n`)
  }
  if (!report.running && args.json !== true && report.captureProblem !== undefined) {
    io.stdout.write(`  capture    unreadable, ignored: ${report.captureProblem}\n`)
  }
  if (!report.running && args.json !== true && report.snapshots.length > 0) {
    io.stdout.write(`  snapshots  ${report.snapshots.map(snapshot => snapshot.name).join(', ')}\n`)
  }
  io.setExitCode(report.running
    ? 0
    : 1)
}
