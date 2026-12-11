import type { Database } from '../../database/index.ts'
import type { OperationContext } from '../TransferService.ts'
import type { TransferResult } from '../types.ts'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { countRows, countTables } from '../counts.ts'
import { exportFailed, writeAtomically } from '../files.ts'

export interface ExportArchiveOptions {
  database: Database
  /** Absolute target path. */
  file: string
  force: boolean
  context: OperationContext
}

/** `CHECKPOINT`, then `dumpDataDir('gzip')`, written atomically. Caller holds the lock as `transfer`. */
export async function exportArchive(options: ExportArchiveOptions): Promise<TransferResult> {
  const { database, file, force, context } = options
  let tableCount = 0
  let rowCount = 0
  try {
    const sizeBytes = await writeAtomically(file, force, async (handle) => {
      context.progress('checkpoint')
      const archive = await database.withInstance(async (pglite) => {
        await pglite.exec('CHECKPOINT')
        context.checkAborted()
        context.progress('count')
        tableCount = await countTables(pglite)
        rowCount = await countRows(pglite)
        context.checkAborted()
        context.progress('archive')
        return pglite.dumpDataDir('gzip')
      })
      context.checkAborted()
      context.progress('write')
      await pipeline(Readable.fromWeb(archive.stream()), handle.createWriteStream())
      context.checkAborted()
    })
    return {
      operation: 'export',
      file,
      sizeBytes,
      format: 'tgz',
      tableCount,
      rowCount,
      durationMs: context.elapsedMs(),
    }
  }
  catch (error) {
    throw exportFailed(file, error)
  }
}
