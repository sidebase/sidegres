import type { StatusResult } from '../../src/index.ts'
import type { ParamIssue, SeedRefreshOptions, SeedResult, SeedRunOptions, SeedVerifyResult } from '../../src/seed/index.ts'
import type { CaptureState, CaptureStopOptions, ExportOptions, OperationOptions, Snapshot, TransferResult } from '../../src/transfer/index.ts'
import type { SnapshotRestoreOptions } from '../../src/transfer/types.ts'
import { vi } from 'vitest'
import { SidegresError } from '../../src/errors.ts'

export const URL = 'postgres://postgres@localhost:5432/postgres'
export const SHADOW = 'postgres://postgres@localhost:5432/prisma-shadow'
export const GENERATION = '00000000-0000-4000-8000-000000000001'
export const statusResult: StatusResult = {
  running: true,
  server: {
    pid: 1,
    mode: 'server',
    port: 5432,
    hosts: ['127.0.0.1'],
    controlSocket: null,
    startedAt: new Date(0).toISOString(),
    toolVersion: '0.1.0',
    pgMajor: '18',
    uptimeMs: 5000,
  },
  url: URL,
  shadowUrl: SHADOW,
  connections: [],
  lock: {
    owner: null,
    heldMs: 0,
    waiting: 0,
    waitingInternal: [],
  },
  capture: null,
  snapshots: [],
}

export const RESULT: TransferResult = {
  operation: 'snapshot.save',
  file: '/h/snapshots/x.tgz',
  sizeBytes: 2048,
  format: 'tgz',
  tableCount: 1,
  rowCount: 3,
  durationMs: 120,
}

export function snapshot(name: string, createdAt: string): Snapshot {
  return {
    name,
    createdAt,
    pgMajor: '18',
    toolVersion: '0.1.0',
    sizeBytes: 1,
    schemaFingerprint: `sha256:${'0'.repeat(64)}`,
    tableCount: 1,
    rowCount: 1,
    origin: 'manual',
  }
}

export function fakeTransfer(snapshots: Snapshot[] = []) {
  let capture: CaptureState | null = null
  return {
    captureStatus: vi.fn(async () => capture),
    captureStart: vi.fn(async () => {
      capture = { baseline: '@capture' as const, startedAt: '2026-11-27T10:00:00.000Z' }
      return capture
    }),
    captureStop: vi.fn(async (_options: CaptureStopOptions) => {
      capture = null
      return {
        ...RESULT,
        operation: 'capture.stop' as const,
        format: 'delta' as const,
        changes: [
          {
            table: 'public.item',
            inserted: 1,
            updated: 2,
            deleted: 0,
          },
        ],
      }
    }),
    export: vi.fn(async (_options: ExportOptions) => ({ ...RESULT, operation: 'export' as const, format: 'sql' as const })),
    snapshotSave: vi.fn(async (_name: string, _options?: OperationOptions) => RESULT),
    snapshotSelections: vi.fn(async () => snapshots.map((snapshot, index) => ({
      snapshot,
      generation: index === snapshots.length - 1
        ? GENERATION
        : `00000000-0000-4000-8000-00000000010${index}`,
    }))),
    snapshotRestore: vi.fn(async (_name: string, _options?: SnapshotRestoreOptions) => ({ ...RESULT, operation: 'snapshot.restore' as const })),
  }
}

export type SeedSummary = NonNullable<StatusResult['seed']>

export function seedSummary(patch: Partial<SeedSummary> = {}): SeedSummary {
  return {
    label: 'acme/app-testdata',
    version: 'v1',
    seededAt: '2026-12-03T10:41:00.000Z',
    refreshedAt: null,
    stale: false,
    newerVersion: null,
    running: null,
    startupError: null,
    canRefresh: true,
    canReset: true,
    canUndo: true,
    canVerify: true,
    refreshParams: ['demo.target_date', 'demo.label'],
    params: { 'demo.target_date': null, 'demo.label': 'x' },
    ...patch,
  }
}

export const SEED_RESULT: SeedResult = {
  operation: 'seed',
  label: 'acme/app-testdata',
  version: 'v2',
  tableCount: 151,
  rowCount: 24_880,
  after: null,
  afterDurationMs: null,
  afterLines: 0,
  afterChangedSchema: false,
  verify: null,
  params: {},
  seedSnapshot: true,
  preSeedSnapshot: true,
  fromCache: false,
  durationMs: 41_000,
}

export function fakeSeed() {
  return {
    run: vi.fn(async (_options?: SeedRunOptions) => SEED_RESULT),
    refresh: vi.fn(async (_options?: SeedRefreshOptions): Promise<SeedResult> => ({ ...SEED_RESULT, operation: 'seed.refresh' })),
    reset: vi.fn(async (_options?: OperationOptions): Promise<SeedResult> => ({ ...SEED_RESULT, operation: 'seed.reset' })),
    undo: vi.fn(async (_options?: OperationOptions): Promise<SeedResult> => ({ ...SEED_RESULT, operation: 'seed.undo' })),
    verify: vi.fn(async (_options?: OperationOptions): Promise<SeedVerifyResult> => ({ total: 42, failed: [] })),
    checkRefreshParams: vi.fn(async (_params: Record<string, unknown>): Promise<ParamIssue[]> => []),
    refreshPreview: vi.fn(async (): Promise<Record<string, unknown>> => {
      throw new SidegresError('SEED_NOT_SEEDED', 'no preview')
    }),
  }
}
