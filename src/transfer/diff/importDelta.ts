import type { OperationContext, TransferService } from '../TransferService.ts'
import type { TransferResult } from '../types.ts'
import type { OnConflict } from './apply.ts'
import { SidegresError } from '../../errors.ts'
import { verifyImportCounts } from '../counts.ts'
import { assertReadable } from '../files.ts'
import { excludedTables } from '../snapshots.ts'
import { applyDelta } from './apply.ts'

export interface ImportDeltaOptions {
  /** Absolute path of the delta file. */
  file: string
  onConflict?: OnConflict
  strict?: boolean
}

/** Merge-import of a delta on the current database. Caller holds the lock. */
export async function importDelta(service: TransferService, context: OperationContext, options: ImportDeltaOptions): Promise<TransferResult> {
  const { file } = options
  const { size: sizeBytes } = await assertReadable(file)
  context.progress('apply')
  const { database } = service
  try {
    const counts = await database.withInstance(async (pglite) => {
      if (pglite.isInTransaction()) {
        throw new SidegresError('INTERNAL_ERROR', 'The database session is inside a transaction; a merge needs it idle')
      }
      const counts = { tableCount: 0, rowCount: 0 }
      const applied = await applyDelta(pglite, file, {
        context,
        logger: service.logger,
        excluded: excludedTables(service),
        onConflict: options.onConflict,
        strict: options.strict,
        async beforeCommit() {
          Object.assign(counts, await verifyImportCounts(pglite, context))
        },
      })
      return {
        ...applied,
        ...counts,
      }
    })
    return {
      operation: 'import',
      file,
      sizeBytes,
      format: 'delta',
      tableCount: counts.tableCount,
      rowCount: counts.rowCount,
      statementCount: counts.statementCount,
      appliedCount: counts.appliedCount,
      skippedCount: counts.skippedCount,
      upsertedCount: counts.upsertedCount,
      durationMs: context.elapsedMs(),
    }
  }
  finally {
    try {
      await database.resetSession()
    }
    catch (error) {
      service.logger.error('Session reset after a delta import failed:', error)
    }
  }
}
