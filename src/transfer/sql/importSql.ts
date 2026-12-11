import type { OperationContext, TransferService } from '../TransferService.ts'
import type { TransferResult } from '../types.ts'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { join } from 'pathe'
import { SidegresError } from '../../errors.ts'
import { errorCode } from '../../home/index.ts'
import { verifyImportCounts } from '../counts.ts'
import { assertReadable } from '../files.ts'
import { saveImportBaseline } from '../snapshots.ts'
import { assertReplacementAvailable } from '../swap.ts'
import { buildReplacement } from '../tempInstance.ts'
import { applySql } from './apply.ts'

const execFileAsync = promisify(execFile)

export interface ImportSqlOptions {
  /** Absolute path of a SQL file or PostgreSQL dump. */
  file: string
  mode: 'replace' | 'merge'
  noBaseline?: boolean
  /** Transaction-local custom settings for the script (`applySql`). */
  settings?: Readonly<Record<string, string>>
}

async function restoreDump(file: string, sqlFile: string, context: OperationContext) {
  context.progress('restore-dump')
  try {
    await execFileAsync('pg_restore', [
      '--no-owner',
      '--no-privileges',
      '--file',
      sqlFile,
      file,
    ], { signal: context.signal })
  }
  catch (error) {
    context.checkAborted()
    if (errorCode(error) === 'ENOENT') {
      throw new SidegresError('IMPORT_FAILED', 'Importing a .dump archive requires pg_restore on the PATH', { cause: error })
    }
    throw error
  }
}

function importFailed(file: string, error: unknown) {
  if (error instanceof SidegresError) {
    return error
  }
  const reason = error instanceof Error
    ? error.message
    : String(error)
  return new SidegresError('IMPORT_FAILED', `Importing ${file} failed: ${reason}. Nothing was changed.`, {
    cause: error,
    details: { file },
  })
}

/** Applies the script to a new database, staged on disk or open in memory. */
async function buildFromSql(service: TransferService, context: OperationContext, file: string, sizeBytes: number, settings?: Readonly<Record<string, string>>) {
  const { built, result } = await buildReplacement({
    dataDir: service.home.dataDir,
    options: service.options,
    context,
    sizeBytes,
    failureCode: 'IMPORT_FAILED',
    source: file,
  }, async (instance) => {
    try {
      const { statementCount } = await applySql(instance.pglite, file, { context, settings })
      context.progress('verify')
      return statementCount
    }
    finally {
      await instance.pglite.exec(instance.sessionResetSql)
    }
  })
  return { built, statementCount: result }
}

async function replaceFromSql(service: TransferService, context: OperationContext, file: string, sizeBytes: number, settings?: Readonly<Record<string, string>>) {
  assertReplacementAvailable(service.database, 'IMPORT_FAILED')
  const { built, statementCount } = await buildFromSql(service, context, file, sizeBytes, settings)
  await service.replaceDatabase(context, built, { failureCode: 'IMPORT_FAILED' })
  return { statementCount, tableCount: built.tableCount, rowCount: built.rowCount }
}

async function mergeSql(service: TransferService, context: OperationContext, file: string, settings?: Readonly<Record<string, string>>) {
  const { database } = service
  try {
    return await database.withInstance(async (pglite) => {
      if (pglite.isInTransaction()) {
        throw new SidegresError('INTERNAL_ERROR', 'The database session is inside a transaction; a merge needs it idle')
      }
      const counts = { tableCount: 0, rowCount: 0 }
      const { statementCount } = await applySql(pglite, file, {
        context,
        settings,
        async beforeCommit() {
          Object.assign(counts, await verifyImportCounts(pglite, context))
        },
      })
      return {
        statementCount,
        ...counts,
      }
    })
  }
  finally {
    try {
      await database.resetSession()
    }
    catch (error) {
      service.logger.error('Session reset after a SQL merge failed:', error)
    }
  }
}

/** Replace: build from the script, then swap. Merge: one transaction on the current database. Caller holds the lock. */
export async function importSql(service: TransferService, context: OperationContext, options: ImportSqlOptions): Promise<TransferResult> {
  const { file, mode, settings } = options
  let scratch: string | undefined
  try {
    const { size: sizeBytes } = await assertReadable(file)
    const format = file.toLowerCase().endsWith('.dump')
      ? 'dump'
      : 'sql'
    let sqlFile = file
    if (format === 'dump') {
      scratch = await mkdtemp(join(tmpdir(), 'sidegres-dump-'))
      sqlFile = join(scratch, 'restore.sql')
      await restoreDump(file, sqlFile, context)
      context.checkAborted()
    }
    context.progress('apply')
    const counts = mode === 'replace'
      ? await replaceFromSql(service, context, sqlFile, sizeBytes, settings)
      : await mergeSql(service, context, sqlFile, settings)
    if (mode === 'replace' && !options.noBaseline) {
      await saveImportBaseline(service, context)
    }
    return {
      operation: 'import',
      file,
      sizeBytes,
      format,
      tableCount: counts.tableCount,
      rowCount: counts.rowCount,
      statementCount: counts.statementCount,
      durationMs: context.elapsedMs(),
    }
  }
  catch (error) {
    throw importFailed(file, error)
  }
  finally {
    if (scratch !== undefined) {
      await rm(scratch, { recursive: true, force: true }).catch((error: unknown) => {
        service.logger.warn('Could not remove temporary dump files:', error)
      })
    }
  }
}
