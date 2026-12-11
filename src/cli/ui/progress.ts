import type { Snapshot, TransferProgress, TransferResult } from '../../transfer/index.ts'
import { formatDuration } from './info.ts'

const PHASES: Readonly<Record<string, string>> = {
  'wait': 'waiting for database',
  'delete': 'deleting snapshot',
  'checkpoint': 'checkpoint',
  'count': 'counting rows',
  'archive': 'archiving data directory',
  'write': 'writing file',
  'check': 'checking archive',
  'load': 'loading archive',
  'verify': 'verifying new database',
  'swap': 'swapping data directory',
  'fingerprint': 'computing schema fingerprint',
  'baseline': 'saving @import baseline',
  'load-baseline': 'loading baseline',
  'compare': 'comparing data',
  'build': 'building empty database',
  'dump': 'dumping SQL',
  'restore-dump': 'converting PostgreSQL dump to SQL',
  'apply': 'applying SQL statements',
  'resolve': 'resolving seed',
  'download': 'downloading seed',
  'checksum': 'checking seed checksums',
  'checks': 'running seed checks',
  'after': 'running after',
  'snapshot': 'saving snapshot',
  'restore': 'restoring snapshot',
  'refresh': 'refreshing seed data',
}

const HEADLINES: Readonly<Record<TransferResult['operation'], string>> = {
  'export': 'exported',
  'import': 'imported',
  'snapshot.save': 'snapshot saved',
  'snapshot.restore': 'snapshot restored',
  'capture.stop': 'capture written',
  'reset': 'database reset',
  'upgrade': 'upgraded',
}

export function formatBytes(bytes: number) {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(1)} ${units[unit]}`
}

/** One line per progress event (view V5). */
export function progressLine(progress: TransferProgress) {
  if (progress.phase === 'after' && progress.done !== undefined && progress.total === undefined)
    return `  ${PHASES.after} (${progress.done}s)`
  if (progress.phase === 'download' && progress.done !== undefined) {
    const asset = progress.detail === undefined
      ? ''
      : ` ${progress.detail}`
    const total = progress.total === undefined
      ? ''
      : ` / ${formatBytes(progress.total)}`
    return `  ${PHASES.download}${asset} ${formatBytes(progress.done)}${total}`
  }
  const label = PHASES[progress.phase] ?? progress.phase
  const text = progress.detail === undefined
    ? label
    : `${label} ${progress.detail}`
  const count = progress.total !== undefined
    ? ` ${progress.done ?? 0} / ${progress.total}`
    : progress.done !== undefined
      ? `: ${progress.done} so far`
      : ''
  return `  ${text}${count}`
}

/** Result summary of view V5. */
export function renderResult(result: TransferResult): string[] {
  const lines = [`${HEADLINES[result.operation]} in ${formatDuration(result.durationMs)}`]
  if (result.file !== null) {
    lines.push(`  file        ${result.file}${result.sizeBytes === null
      ? ''
      : ` (${formatBytes(result.sizeBytes)})`}`)
  }
  lines.push(`  tables      ${result.tableCount}`, `  rows        ${result.rowCount}`)
  if (result.statementCount !== undefined && result.statementCount !== null) {
    lines.push(`  statements  ${result.statementCount}`)
  }
  if (result.changes !== undefined) {
    lines.push(`  changes     ${result.changes.length === 0
      ? 'none'
      : `${result.changes.length} tables`}`)
    for (const change of result.changes) {
      lines.push(`    ${change.table}  +${change.inserted} ~${change.updated} -${change.deleted}`)
    }
  }
  if (result.appliedCount !== undefined) {
    lines.push(`  applied     ${result.appliedCount}`)
  }
  if (result.skippedCount !== undefined && result.skippedCount > 0) {
    lines.push(`  skipped     ${result.skippedCount}`)
  }
  if (result.upsertedCount !== undefined && result.upsertedCount > 0) {
    lines.push(`  upserted    ${result.upsertedCount}`)
  }
  return lines
}

/** `snapshot list`: name, creation time, size, Postgres major. */
export function renderSnapshotList(snapshots: readonly Snapshot[]): string[] {
  if (snapshots.length === 0) {
    return ['no snapshots']
  }
  const rows = snapshots.map(snapshot => [
    snapshot.name,
    snapshot.createdAt,
    formatBytes(snapshot.sizeBytes),
    `pg ${snapshot.pgMajor}`,
  ])
  const widths = rows[0]?.map((_, column) => Math.max(...rows.map(row => row[column]?.length ?? 0))) ?? []
  return rows.map(row => row.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join('  ').trimEnd())
}
