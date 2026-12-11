import type { OperationContext, TransferService } from '../TransferService.ts'
import type { TransferResult } from '../types.ts'
import { openAsBlob } from 'node:fs'
import { stat } from 'node:fs/promises'
import { resolve } from 'pathe'
import { PG_MAJOR } from '../../database/index.ts'
import { SidegresError } from '../../errors.ts'
import { readSnapshotRecord } from '../../home/index.ts'
import { readArchiveMajor } from '../archive/index.ts'
import { countRows, countTables } from '../counts.ts'
import { exportFailed } from '../files.ts'
import { excludedTables } from '../snapshots.ts'
import { withTempInstance } from '../tempInstance.ts'
import { compareDatabases } from './compare.ts'
import { writeDeltaFile } from './DeltaWriter.ts'

export interface DeltaBaseline {
  /** `.tgz` data directory archive. */
  archive: string
  /** Header text after `-- baseline: `. */
  label: string
}

export interface ExportDeltaOptions {
  baseline: DeltaBaseline
  /** Absolute target path. */
  file: string
  force: boolean
  operation: 'export' | 'capture.stop'
}

function baselineNotFound(since: string, reason: string) {
  return new SidegresError('BASELINE_NOT_FOUND', `No baseline ${since}: ${reason}`, {
    details: { since },
  })
}

function majorMismatch(since: string, found: string) {
  return new SidegresError('PG_MAJOR_MISMATCH', `Baseline ${since} was taken with Postgres ${found}, but this version runs Postgres ${PG_MAJOR}`, {
    details: { since, found, expected: PG_MAJOR },
  })
}

/** A path to a `.tgz` (by extension or a path separator), otherwise a snapshot name such as `@import` or `@capture`. */
export function looksLikeArchivePath(since: string) {
  const lower = since.toLowerCase()
  return lower.endsWith('.tgz') || lower.endsWith('.tar.gz') || since.includes('/') || since.includes('\\')
}

export async function resolveBaseline(service: TransferService, since: string): Promise<DeltaBaseline> {
  if (looksLikeArchivePath(since)) {
    const archive = resolve(since)
    const found = await stat(archive).then(info => info.isFile(), () => false)
    if (!found) {
      throw baselineNotFound(since, `${archive} does not exist`)
    }
    const major = await readArchiveMajor(archive)
    if (major === null) {
      throw baselineNotFound(since, `${archive} is not a data directory archive`)
    }
    if (major !== PG_MAJOR) {
      throw majorMismatch(since, major)
    }
    return { archive, label: archive }
  }
  const record = await readSnapshotRecord(service.home.homeDir, since)
  if (record === null) {
    throw baselineNotFound(since, 'no snapshot of that name')
  }
  const { snapshot, archive } = record
  if (snapshot.pgMajor !== PG_MAJOR) {
    throw majorMismatch(since, snapshot.pgMajor)
  }
  return { archive, label: `${since} ${snapshot.createdAt}` }
}

/**
 * Loads the baseline into a temporary instance and writes the delta against the current database. The current database
 * stays under the transfer lock until the file is written.
 */
export async function exportDelta(service: TransferService, context: OperationContext, options: ExportDeltaOptions): Promise<TransferResult> {
  const { file } = options
  try {
    context.progress('load-baseline', undefined, undefined, options.baseline.label)
    const blob = await openAsBlob(options.baseline.archive)
    const written = await service.database.withInstance(async (pglite) => {
      if (pglite.isInTransaction()) {
        throw new SidegresError('INTERNAL_ERROR', 'The database session is inside a transaction; a delta needs it idle')
      }
      return withTempInstance({ loadDataDir: blob, extensions: service.options.extensions }, async (baseline) => {
        context.checkAborted()
        context.progress('compare')
        const plan = await compareDatabases(baseline.pglite, pglite, {
          excluded: excludedTables(service),
          logger: service.logger,
        })
        context.checkAborted()
        context.progress('write')
        const result = await writeDeltaFile({
          plan,
          current: pglite,
          header: {
            baseline: options.baseline.label,
            createdAt: new Date(service.clock()).toISOString(),
          },
          file,
          force: options.force,
        })
        return { ...result, tableCount: await countTables(pglite), rowCount: await countRows(pglite) }
      })
    })
    return {
      operation: options.operation,
      file,
      sizeBytes: written.sizeBytes,
      format: 'delta',
      tableCount: written.tableCount,
      rowCount: written.rowCount,
      statementCount: written.statementCount,
      changes: written.changes,
      durationMs: context.elapsedMs(),
    }
  }
  catch (error) {
    throw exportFailed(file, error)
  }
}
