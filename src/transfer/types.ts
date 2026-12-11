import type { CaptureState, Snapshot } from '../home/index.ts'

export type { CaptureState, Snapshot } from '../home/index.ts'

export type TransferOperation = 'export' | 'import' | 'snapshot.save' | 'snapshot.restore' | 'capture.stop' | 'reset' | 'upgrade'

export interface TableChanges {
  table: string
  inserted: number
  updated: number
  deleted: number
}

/** Returned by every transfer operation (`40_data_model.md`). */
export interface TransferResult {
  operation: TransferOperation
  /** Absolute path written or read. */
  file: string | null
  sizeBytes: number | null
  format: 'sql' | 'dump' | 'tgz' | 'delta' | null
  tableCount: number
  rowCount: number
  statementCount?: number | null
  /** Delta import: statements that changed a row. */
  appliedCount?: number
  /** Delta import with `--on-conflict update|skip`: statements that affected no row. */
  skippedCount?: number
  /** Delta import with `--on-conflict update`: inserts that updated an existing row. */
  upsertedCount?: number
  changes?: TableChanges[]
  durationMs: number
}

export interface TransferProgress {
  phase: string
  done?: number
  total?: number
  /** Subject of the phase, e.g. the baseline name. */
  detail?: string
}

export type ProgressCallback = (progress: TransferProgress) => void

export function progressUpdate(phase: string, done?: number, total?: number, detail?: string): TransferProgress {
  const update: TransferProgress = { phase }
  if (done !== undefined) {
    update.done = done
  }
  if (total !== undefined) {
    update.total = total
  }
  if (detail !== undefined) {
    update.detail = detail
  }
  return update
}

export interface OperationOptions {
  onProgress?: ProgressCallback
  /** Stops the operation between steps, e.g. the control request's signal. */
  signal?: AbortSignal
  /**
   * Cancels the operation only while it waits for the database lock the first time, e.g. when its control client
   * disconnected. Once it held the lock, it runs to the end.
   */
  lockWaitSignal?: AbortSignal
}

export interface ExportOptions extends OperationOptions {
  file: string
  format?: 'sql' | 'tgz'
  onlyStructure?: boolean
  onlyData?: boolean
  /** Snapshot name, `@import`, `@capture`, or a `.tgz` path. */
  since?: string
  force?: boolean
}

export interface ImportOptions extends OperationOptions {
  file: string
  mode: 'replace' | 'merge'
  onConflict?: 'error' | 'update' | 'skip'
  noBaseline?: boolean
  strict?: boolean
  /** SQL files and dumps: custom settings (`prefix.name`) that exist only during the import. */
  settings?: Readonly<Record<string, string>>
}

export interface SnapshotSaveOptions extends OperationOptions {
  /** Overwrite an existing snapshot of that name. */
  force?: boolean
  /** With `force`: overwrite only this generation (`snapshotSelections`); another one fails with `SNAPSHOT_CHANGED`. */
  expectedGeneration?: string
}

export interface SnapshotRestoreOptions extends OperationOptions {
  expectedGeneration?: string
}

export interface CaptureStartOptions extends OperationOptions {
  /** Replace an active capture's baseline. */
  restart?: boolean
}

export interface CaptureStopOptions extends OperationOptions {
  /** Default `delta-<timestamp>.sql` in the working directory. */
  file?: string
  discard?: boolean
  force?: boolean
  /** `startedAt` of the capture to stop; another capture fails with `CAPTURE_NOT_ACTIVE`. */
  expectedStartedAt?: string
}

export interface ResetOptions extends OperationOptions {
  to?: string
}

export interface TransferOperations {
  export: (options: ExportOptions) => Promise<TransferResult>
  import: (options: ImportOptions) => Promise<TransferResult>
  snapshotSave: (name: string, options?: SnapshotSaveOptions) => Promise<TransferResult>
  snapshotList: () => Promise<Snapshot[]>
  snapshotRestore: (name: string, options?: OperationOptions) => Promise<TransferResult>
  snapshotDelete: (name: string, options?: OperationOptions) => Promise<void>
  captureStart: (options?: CaptureStartOptions) => Promise<CaptureState>
  captureStop: (options?: CaptureStopOptions) => Promise<TransferResult>
  captureStatus: () => Promise<CaptureState | null>
  reset: (options?: ResetOptions) => Promise<TransferResult>
}
