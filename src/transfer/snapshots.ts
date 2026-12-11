import type { Snapshot } from '../home/index.ts'
import type { OperationContext, TransferService } from './TransferService.ts'
import type { TransferResult } from './types.ts'
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { PG_MAJOR } from '../database/index.ts'
import { SidegresError } from '../errors.ts'
import { ensureSnapshotDir, hasLegacySnapshotFiles, missingSnapshot, readSnapshotRecord, snapshotFiles, writeSnapshotMeta } from '../home/index.ts'
import { TOOL_VERSION } from '../version.ts'
import { exportArchive } from './archive/index.ts'
import { buildEmpty } from './buildEmpty.ts'
import { deltaExclusions } from './diff/exclusions.ts'
import { schemaFingerprint } from './diff/fingerprint.ts'
import { assertReplacementAvailable } from './swap.ts'

export function excludedTables(service: TransferService) {
  return deltaExclusions(service.options.excludeTables)
}

type SaveSnapshotOptions = { force: boolean, expectedGeneration?: string } & (
  | { origin: 'capture', captureStartedAt: string }
  | { origin: Exclude<Snapshot['origin'], 'capture'> }
)

/** Archive first, metadata last: the snapshot exists, or replaces the previous one, once its metadata is written. Name checked by the caller. */
export async function saveSnapshot(service: TransferService, context: OperationContext, name: string, options: SaveSnapshotOptions): Promise<TransferResult> {
  const { homeDir } = service.home
  const previous = await readSnapshotRecord(homeDir, name, { forMutation: true })
  if (!options.force && previous !== null) {
    throw new SidegresError('SNAPSHOT_EXISTS', `Snapshot ${name} exists; pass --force to overwrite it`, {
      details: { name },
    })
  }
  if (options.expectedGeneration !== undefined && previous !== null && previous.generation !== options.expectedGeneration) {
    throw new SidegresError('SNAPSHOT_CHANGED', `Snapshot ${name} changed after the overwrite was confirmed. Save again to overwrite it.`, {
      details: { name },
    })
  }
  const archiveId = previous !== null || await hasLegacySnapshotFiles(homeDir, name)
    ? randomUUID()
    : undefined
  const { archive } = snapshotFiles(homeDir, name, archiveId)
  await ensureSnapshotDir(homeDir)
  context.progress('fingerprint')
  context.checkAborted()
  const fingerprint = await service.database.withInstance(pglite => schemaFingerprint(pglite, excludedTables(service)))
  let result: TransferResult
  try {
    result = await exportArchive({
      database: service.database,
      file: archive,
      force: true,
      context,
    })
    await writeSnapshotMeta(homeDir, {
      name,
      createdAt: new Date().toISOString(),
      pgMajor: PG_MAJOR,
      toolVersion: TOOL_VERSION,
      sizeBytes: result.sizeBytes ?? 0,
      schemaFingerprint: fingerprint,
      tableCount: result.tableCount,
      rowCount: result.rowCount,
      origin: options.origin,
    }, {
      archiveId,
      captureStartedAt: options.origin === 'capture'
        ? options.captureStartedAt
        : undefined,
      beforePublish: () => context.checkAborted(),
    })
  }
  catch (error) {
    await rm(archive, { force: true }).catch(() => {})
    throw error
  }
  if (previous !== null) {
    await rm(previous.archive, { force: true }).catch((error: unknown) => {
      const reason = error instanceof Error
        ? error.message
        : String(error)
      service.logger.warn(`Could not remove the previous archive ${previous.archive}: ${reason}`)
    })
  }
  return {
    ...result,
    operation: 'snapshot.save',
    durationMs: context.elapsedMs(),
  }
}

/** Build from the snapshot's archive and swap it in (`snapshot restore`, `reset --to`). */
export async function restoreSnapshot(service: TransferService, context: OperationContext, name: string, operation: 'snapshot.restore' | 'reset', expectedGeneration?: string): Promise<TransferResult> {
  const record = await readSnapshotRecord(service.home.homeDir, name)
  if (expectedGeneration !== undefined && record?.generation !== expectedGeneration) {
    throw new SidegresError('SNAPSHOT_CHANGED', `Snapshot ${name} changed after it was selected. Select it again before restoring.`, {
      details: { name },
    })
  }
  if (record === null) {
    throw await missingSnapshot(service.home.homeDir, name)
  }
  const { snapshot, archive: file } = record
  if (snapshot.pgMajor !== PG_MAJOR) {
    throw new SidegresError('PG_MAJOR_MISMATCH', `Snapshot ${name} was taken with Postgres ${snapshot.pgMajor}, but this version runs Postgres ${PG_MAJOR}`, {
      details: { name, found: snapshot.pgMajor, expected: PG_MAJOR },
    })
  }
  const counts = await service.replaceFromArchive(context, file, { failureCode: 'IMPORT_FAILED' })
  return {
    operation,
    file,
    format: 'tgz',
    ...counts,
    durationMs: context.elapsedMs(),
  }
}

/** Swaps in a fresh empty database. */
export async function resetEmpty(service: TransferService, context: OperationContext): Promise<TransferResult> {
  assertReplacementAvailable(service.database, 'IMPORT_FAILED')
  context.progress('build')
  const built = await buildEmpty(service.home.dataDir, service.options)
  await service.replaceDatabase(context, built, { failureCode: 'IMPORT_FAILED' })
  return {
    operation: 'reset',
    file: null,
    sizeBytes: null,
    format: null,
    tableCount: 0,
    rowCount: 0,
    durationMs: context.elapsedMs(),
  }
}

/** After a replace-import. A failure is only logged: the data is replaced already, and the baseline only affects `export --since @import`. */
export async function saveImportBaseline(service: TransferService, context: OperationContext) {
  context.progress('baseline')
  try {
    await saveSnapshot(service, context, '@import', { origin: 'import', force: true })
  }
  catch (error) {
    service.logger.warn(`Saving the @import baseline failed: ${error instanceof Error
      ? error.message
      : String(error)}`)
  }
}

/** Replace-import of a `.tgz`, then the `@import` baseline unless `noBaseline`. */
export async function importArchive(service: TransferService, context: OperationContext, file: string, noBaseline: boolean): Promise<TransferResult> {
  const counts = await service.replaceFromArchive(context, file, { failureCode: 'IMPORT_FAILED' })
  if (!noBaseline) {
    await saveImportBaseline(service, context)
  }
  return {
    operation: 'import',
    file,
    format: 'tgz',
    ...counts,
    durationMs: context.elapsedMs(),
  }
}
