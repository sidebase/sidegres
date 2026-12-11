import { z } from 'zod'
import { captureStateSchema, serverInfoSchema } from '../home/index.ts'

export const connectionInfoSchema = z.object({
  id: z.number(),
  applicationName: z.string(),
  database: z.enum(['main', 'shadow']),
  transactionStatus: z.enum(['I', 'T', 'E']),
  /** Epoch ms. */
  connectedAt: z.number(),
  lastSql: z.string(),
  isBorrowing: z.boolean(),
})

export const lockStatusSchema = z.object({
  owner: z.string().nullable(),
  heldMs: z.number(),
  waiting: z.number(),
  waitingInternal: z.array(z.enum(['wal-flush', 'transfer', 'reopen'])),
})

export const snapshotSummarySchema = z.object({
  name: z.string(),
  createdAt: z.string(),
  sizeBytes: z.number(),
})

/** `StatusResult.seed`: read for every start screen (Esc at home), so it never queries the database or the network. */
export const seedSummarySchema = z.object({
  label: z.string(),
  version: z.string().nullable(),
  seededAt: z.string().nullable(),
  refreshedAt: z.string().nullable(),
  /** Result of the last staleness check (start, refresh, menu); not re-run here. */
  stale: z.boolean().nullable(),
  newerVersion: z.string().nullable(),
  running: z.object({
    operation: z.string(),
    phase: z.string(),
    startedAt: z.string(),
  }).nullable(),
  startupError: z.object({
    code: z.string(),
    message: z.string(),
  }).nullable(),
  canRefresh: z.boolean(),
  canReset: z.boolean(),
  canUndo: z.boolean(),
  canVerify: z.boolean(),
  refreshParams: z.array(z.string()),
  /** The data was replaced outside the seed (import, snapshot restore, reset). Optional for older servers. */
  detached: z.boolean().optional(),
  /** The config names another source than the one that seeded the data. Optional for older servers. */
  sourceChanged: z.boolean().optional(),
  /** Every known param; `null` = unset (schema default). */
  params: z.record(z.string(), z.unknown()),
  /** The seed defines a refresh step (the release ships its file). Optional for older servers. */
  hasRefreshStep: z.boolean().optional(),
  /** Memory server: no snapshots. Optional for older servers. */
  memory: z.boolean().optional(),
  /** An `isStale` hook exists, so `stale: null` means unknown. Optional for older servers. */
  hasStaleCheck: z.boolean().optional(),
  /** The seed runs `after` (migrations on top of the release). Optional for older servers. */
  hasAfter: z.boolean().optional(),
  /** `refreshParams` with type and description. Optional for older servers. */
  refreshParamFields: z.array(z.object({
    key: z.string(),
    type: z.enum([
      'string',
      'date',
      'number',
      'boolean',
    ]),
    description: z.string().nullable(),
  })).optional(),
})

export type SeedSummary = z.infer<typeof seedSummarySchema>

/** Answer of the `status` control method and of `SidegresServer.status()`. */
export const statusResultSchema = z.object({
  running: z.literal(true),
  server: serverInfoSchema.extend({
    uptimeMs: z.number(),
  }),
  url: z.string(),
  shadowUrl: z.string().nullable(),
  connections: z.array(connectionInfoSchema),
  lock: lockStatusSchema,
  capture: captureStateSchema.nullable(),
  /** Capture state could not be read; `capture` is then `null`. */
  captureProblem: z.string().optional(),
  snapshots: z.array(snapshotSummarySchema),
  /** `null` without a configured seed; absent from older servers. Non-strict object: older clients drop it. */
  seed: seedSummarySchema.nullable().optional(),
})

export type StatusResult = z.infer<typeof statusResultSchema>
export type SnapshotSummary = z.infer<typeof snapshotSummarySchema>
