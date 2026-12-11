import type { TransferService } from '../../../transfer/index.ts'
import type { ResultBlock } from '../result.ts'
import type { TuiSession } from '../ui.ts'
import { localTimestamp } from '../../../transfer/files.ts'
import { errorResultBlock, neutralResultBlock, transferResultBlock } from '../result.ts'
import { askOutputFile, isShutdown, withPhases } from './context.ts'

export interface ExportActionContext {
  session: TuiSession
  transfer: Pick<TransferService, 'export'>
  signal: AbortSignal
  /** Relative file names resolve against it. */
  cwd: string
  now: () => number
  exists?: (path: string) => Promise<boolean>
}

/** `export-YYYYMMDD-HHMMSS.sql` in local time. */
export function exportKeyFile(now: number) {
  return `export-${localTimestamp(now)}.sql`
}

/** Export: file name, overwrite check, export with progress. `null`: shutdown, no result block. */
export async function runExport(context: ExportActionContext): Promise<ResultBlock | null> {
  const { session, transfer, signal } = context
  const initial = exportKeyFile(context.now())
  const target = await askOutputFile(session, {
    message: 'Export file',
    initial,
    cwd: context.cwd,
    exists: context.exists,
  })
  if (target === null) {
    return signal.aborted
      ? null
      : neutralResultBlock('Export cancelled')
  }
  try {
    const result = await withPhases(session, signal, (_phases, options) => transfer.export({
      ...options,
      file: target.file,
      ...(target.force
        ? { force: true }
        : {}),
    }))
    return transferResultBlock('export', '', result)
  }
  catch (error) {
    if (isShutdown(error, signal))
      return null
    return errorResultBlock(error, 'Export')
  }
}
