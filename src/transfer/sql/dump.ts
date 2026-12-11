import type { PGlite } from '@electric-sql/pglite'
import type { Database } from '../../database/index.ts'
import type { Logger } from '../../logger.ts'
import type { OperationContext, WithLock } from '../TransferService.ts'
import type { TransferResult } from '../types.ts'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { SidegresError } from '../../errors.ts'
import { countRows, countTables } from '../counts.ts'
import { exportFailed, writeAtomically } from '../files.ts'
import { dumpInWorker } from './dumpWorkerClient.ts'

export interface DumpSqlOptions {
  /** Absolute target path. */
  file: string
  force: boolean
  logger: Logger
  extensions: readonly string[]
  onlyStructure?: boolean
  onlyData?: boolean
  context: OperationContext
  withLock: WithLock
}

const BASE_ARGS = [
  '--no-owner',
  '--no-privileges',
  '--inserts',
  '--rows-per-insert=500',
]

export function pgDumpArgs(options: { onlyStructure?: boolean, onlyData?: boolean }) {
  if (options.onlyStructure && options.onlyData) {
    throw new SidegresError('USAGE', '--only-structure and --only-data exclude each other')
  }
  return [
    ...BASE_ARGS,
    ...(options.onlyStructure
      ? ['--schema-only']
      : []),
    ...(options.onlyData
      ? ['--data-only']
      : []),
  ]
}

function assertIdle(pglite: PGlite) {
  if (pglite.isInTransaction()) {
    throw new SidegresError('INTERNAL_ERROR', 'The database session is inside a transaction; its data directory cannot be copied')
  }
}

async function snapshotDataDir(pglite: PGlite) {
  assertIdle(pglite)
  await pglite.exec('CHECKPOINT')
  return (await pglite.dumpDataDir('gzip')).arrayBuffer()
}

/** Plain `pg_dump` output with `INSERT` rows, written atomically. Holds the lock only to count and copy the data directory. */
export async function dumpSql(database: Database, options: DumpSqlOptions): Promise<TransferResult> {
  const { file, force, context } = options
  const args = pgDumpArgs(options)
  let tableCount = 0
  let rowCount = 0
  try {
    const sizeBytes = await writeAtomically(file, force, async (handle) => {
      context.progress('count')
      const archive = await options.withLock(() => database.withInstance(async (pglite) => {
        tableCount = await countTables(pglite)
        rowCount = options.onlyStructure
          ? 0
          : await countRows(pglite)
        context.checkAborted()
        return snapshotDataDir(pglite)
      }))
      context.progress('dump')
      const dump = await dumpInWorker({
        archive,
        extensions: options.extensions,
        args,
        stripPolicy: !options.onlyData,
      }, context, options.logger)
      context.checkAborted()
      context.progress('write')
      await pipeline(Readable.from([
        new Uint8Array(dump),
      ]), handle.createWriteStream())
      context.checkAborted()
    })
    return {
      operation: 'export',
      file,
      sizeBytes,
      format: 'sql',
      tableCount,
      rowCount,
      durationMs: context.elapsedMs(),
    }
  }
  catch (error) {
    throw exportFailed(file, error)
  }
}
