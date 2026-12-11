import type { TransferResult } from './types.ts'
import { isAbsolute } from 'pathe'
import { z } from 'zod'
import { captureStateSchema, snapshotGenerationSchema, snapshotSchema } from '../home/index.ts'

/** Control requests carry absolute paths: the client resolves them against its own working directory. */
const absolutePath = z.string().min(1).refine(isAbsolute, 'expected an absolute path')

export const exportParamsSchema = z.object({
  file: absolutePath,
  format: z.enum(['sql', 'tgz']).optional(),
  onlyStructure: z.boolean().optional(),
  onlyData: z.boolean().optional(),
  since: z.string().min(1).optional(),
  force: z.boolean().optional(),
})

export const importParamsSchema = z.object({
  file: absolutePath,
  mode: z.enum(['replace', 'merge']),
  onConflict: z.enum(['error', 'update', 'skip']).optional(),
  noBaseline: z.boolean().optional(),
  strict: z.boolean().optional(),
})

/** Separate method: an older server's `import` would strip `settings` and import with defaults. */
export const importWithSettingsParamsSchema = importParamsSchema.extend({
  settings: z.record(z.string(), z.string()),
})

export const snapshotNameParamsSchema = z.object({
  name: z.string(),
})
export const snapshotSaveParamsSchema = snapshotNameParamsSchema.extend({
  force: z.boolean().optional(),
})
export const snapshotRestoreParamsSchema = snapshotNameParamsSchema.extend({
  expectedGeneration: snapshotGenerationSchema.optional(),
})
export const resetParamsSchema = z.object({
  to: z.string().optional(),
  expectedGeneration: snapshotGenerationSchema.optional(),
}).refine(params => params.expectedGeneration === undefined || params.to !== undefined, {
  path: ['expectedGeneration'],
  message: 'requires a snapshot name',
})
export const captureStartParamsSchema = z.object({
  restart: z.boolean().optional(),
})
export const captureStopParamsSchema = z.object({
  file: absolutePath.optional(),
  discard: z.boolean().optional(),
  force: z.boolean().optional(),
  expectedStartedAt: z.string().optional(),
})
export const captureStatusResultSchema = captureStateSchema.nullable()

export const transferResultSchema = z.object({
  operation: z.enum([
    'export',
    'import',
    'snapshot.save',
    'snapshot.restore',
    'capture.stop',
    'reset',
    'upgrade',
  ]),
  file: z.string().nullable(),
  sizeBytes: z.number().nullable(),
  format: z.enum(['sql', 'dump', 'tgz', 'delta']).nullable(),
  tableCount: z.number(),
  rowCount: z.number(),
  statementCount: z.number().nullable().optional(),
  appliedCount: z.number().optional(),
  skippedCount: z.number().optional(),
  upsertedCount: z.number().optional(),
  changes: z.array(z.object({
    table: z.string(),
    inserted: z.number(),
    updated: z.number(),
    deleted: z.number(),
  })).optional(),
  durationMs: z.number(),
}) satisfies z.ZodType<TransferResult>

export const snapshotListSchema = z.array(snapshotSchema)
export const snapshotDeleteResultSchema = z.object({
  deleted: z.string(),
})
