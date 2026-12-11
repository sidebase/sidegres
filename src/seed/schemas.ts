import type { SeedCacheRemoved } from './cache.ts'
import type { SeedDefinition, SeedState } from './define.ts'
import { z } from 'zod'
import { silentLogger } from '../logger.ts'
import { SeedCache, seedCacheLimits } from './cache.ts'
import { seedStateSchema } from './state.ts'

const count = z.number().int().nonnegative()

/** What a seed asks about before replacing data; also the details of `SEED_DATA_PRESENT`. */
export const seedConfirmInfoSchema = z.object({
  tableCount: z.number(),
  rowCount: z.number(),
  label: z.string(),
  version: z.string(),
  /** Memory server: no `@pre-seed`, the current data is lost. */
  memory: z.boolean(),
})

export const verifyRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  ok: z.boolean(),
})

export const seedVerifyResultSchema = z.object({
  total: count,
  failed: z.array(verifyRowSchema),
})

export type SeedVerifyResult = z.infer<typeof seedVerifyResultSchema>

export const seedResultSchema = z.object({
  operation: z.enum([
    'seed',
    'seed.refresh',
    'seed.reset',
    'seed.undo',
  ]),
  label: z.string(),
  version: z.string(),
  tableCount: count,
  rowCount: count,
  /** Safe label of `after`: its executable or `function`, never its arguments; `null` without one. */
  after: z.string().nullable(),
  afterDurationMs: z.number().nonnegative().nullable(),
  /** Non-blank output lines of `after`; 0 without one. Defaults for older servers. */
  afterLines: count.default(0),
  /** `after` changed the user tables or their columns: refresh and verify SQL of the release may no longer fit. */
  afterChangedSchema: z.boolean().default(false),
  verify: seedVerifyResultSchema.nullable(),
  /** Effective params; `null` = unset (schema default). */
  params: z.record(z.string(), z.unknown()),
  /** `@seed` was saved by this operation. */
  seedSnapshot: z.boolean(),
  preSeedSnapshot: z.boolean(),
  fromCache: z.boolean(),
  durationMs: z.number().nonnegative(),
})

export type SeedResult = z.infer<typeof seedResultSchema>

export const seedStatusSchema = z.object({
  configured: z.boolean(),
  label: z.string(),
  sourceId: z.string(),
  seeded: seedStateSchema.nullable(),
  stale: z.boolean().nullable(),
  paramsChanged: z.object({
    refresh: z.array(z.string()),
    full: z.array(z.string()),
  }),
  newerVersion: z.string().nullable(),
  configChangedSinceStart: z.boolean(),
  project: z.object({
    snapshots: z.array(z.object({
      name: z.string(),
      bytes: count,
    })),
    filesBytes: count,
  }),
  cache: z.object({ bytes: count, limitBytes: count, sources: count }),
  running: z.enum(['idle', 'seeding', 'refreshing']),
  /** Every known param with its stored value; `null` = unset (schema default). */
  params: z.record(z.string(), z.unknown()),
})

export type SeedStatus = z.infer<typeof seedStatusSchema>

/** Eviction rules, or with `all` the whole global cache. Needs neither a config nor a server. */
export async function pruneSeedCache(options: { all?: boolean, root?: string } = {}): Promise<SeedCacheRemoved> {
  return cacheAt(options.root).prune({
    ...(options.all === undefined
      ? {}
      : { all: options.all }),
  })
}

function cacheAt(root: string | undefined) {
  return new SeedCache(root === undefined
    ? {}
    : { root })
}

/** Global cache figures for status; an unreadable cache counts as empty (status never fails on it). */
export async function seedCacheUsage(root?: string): Promise<SeedStatus['cache']> {
  try {
    return await cacheAt(root).usage()
  }
  catch {
    try {
      return { bytes: 0, limitBytes: seedCacheLimits().maxBytes, sources: 0 }
    }
    catch {
      return { bytes: 0, limitBytes: 0, sources: 0 }
    }
  }
}

/** The stored latest tag when it differs from the seeded version of the same source; no network. */
export async function cachedNewerVersion(definition: Pick<SeedDefinition, 'checkLatest' | 'sourceId'>, state: SeedState | null): Promise<string | null> {
  if (definition.checkLatest === undefined || state === null || state.sourceId !== definition.sourceId)
    return null
  const checkLatest = definition.checkLatest.bind(definition)
  const latest = await checkLatest({
    cachedOnly: true,
    maxAgeMs: 0,
    now: Date.now,
    signal: new AbortController().signal,
    logger: silentLogger,
  }).catch(() => null)
  return latest === null || latest.tag === state.version
    ? null
    : latest.tag
}

/** Details of a seed error after the refresh committed: seeding again would drop the refreshed data. */
export const appliedDetailsSchema = z.object({
  applied: z.literal(true),
})
