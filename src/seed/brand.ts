import type { ParamsSchema, SeedDefinition } from './define.ts'
import { z } from 'zod'

export const SEED_KIND = 'sidegres.seed'
export const SEED_CONTRACT = 1
/** Largest delay `setTimeout` honours; longer ones fire at once. */
export const MAX_TIMER_MS = 2_147_483_647

export interface SeedBrand {
  readonly kind: typeof SEED_KIND
  readonly contract: typeof SEED_CONTRACT
}

/** Structural: also matches definitions made by another copy of the package. */
export function isSeedBrand(value: unknown): value is SeedBrand {
  return typeof value === 'object'
    && value !== null
    && 'kind' in value
    && value.kind === SEED_KIND
    && 'contract' in value
    && value.contract === SEED_CONTRACT
}

const hook = z.custom<(...args: never[]) => unknown>(value => typeof value === 'function', 'must be a function')

const paramsSchemaShape = z.object({
  '~standard': z.object({
    version: z.literal(1),
    validate: hook,
  }),
})

/** Options shared by `defineSeed` input and the definition the seed service reads. */
export const seedOptionFields = {
  params: z.custom<ParamsSchema>(value => paramsSchemaShape.safeParse(value).success, 'must be a Standard Schema v1 object').optional(),
  paramValues: z.record(z.string(), z.unknown()).optional(),
  refreshOn: z.array(z.string()).optional(),
  after: z.union([
    z.string().min(1),
    z.tuple([
      z.string().min(1),
    ], z.string()),
    hook,
  ]).optional(),
  verifyOnSeed: z.boolean().optional(),
  afterTimeoutMs: z.number().int().positive().max(MAX_TIMER_MS).optional(),
  hookTimeoutMs: z.number().int().positive().max(MAX_TIMER_MS).optional(),
}

export const seedAutoSchema = z.union([
  z.literal(false),
  z.literal('if-empty'),
  z.literal('refresh'),
])

const seedShape = z.looseObject({
  label: z.string(),
  sourceId: z.string(),
  versioned: z.boolean().optional(),
  pinnedVersion: z.string().optional(),
  auto: seedAutoSchema,
  ...seedOptionFields,
  cacheDir: z.string().optional(),
  resolve: hook,
  apply: hook,
  refresh: hook.optional(),
  isStale: hook.optional(),
  verify: hook.optional(),
  checkLatest: hook.optional(),
})

/** Brand plus the fields and hooks the seed service calls; structural like the brand. */
export function isSeedShape(value: unknown): value is SeedDefinition {
  return isSeedBrand(value) && seedShape.safeParse(value).success
}
