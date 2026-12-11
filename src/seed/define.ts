import type { Logger } from '../logger.ts'
import { isAbsolute, resolve as resolvePath } from 'pathe'
import { z } from 'zod'
import { SidegresError } from '../errors.ts'
import { isSeedShape, SEED_CONTRACT, SEED_KIND, seedAutoSchema, seedOptionFields } from './brand.ts'

/** Standard Schema v1, typed structurally; zod ≥ 3.24 / 4, valibot, arktype all match. */
export interface ParamsSchema<In = unknown, Out = In> {
  readonly '~standard': {
    readonly version: 1
    readonly validate: (value: unknown) => unknown
    readonly types?: { readonly input: In, readonly output: Out }
  }
}

export type ParamsIn<P> = P extends ParamsSchema<infer I, unknown> ? I : never
export type ParamsOut<P> = P extends ParamsSchema<unknown, infer O> ? O : never

export type SeedAuto = false | 'if-empty' | 'refresh'

export type ProgressFn = (phase: string, done?: number, total?: number, detail?: string) => void

export interface ResolveContext {
  offline: boolean
  signal: AbortSignal
  progress: ProgressFn
  logger: Logger
  configDir: string
  /** Requested release tag (`seed run --tag`); sources without versions ignore it. */
  version?: string
}

export interface AfterContext {
  url: string
  dir: string
  params: Record<string, unknown>
  signal: AbortSignal
}

export type SeedAfter = string | string[] | ((ctx: AfterContext) => Promise<void>)

/** Internal: input of `SeedDefinition.checkLatest`. */
export interface LatestCheckContext {
  /** Read only the stored result; no network. */
  cachedOnly: boolean
  /** A stored result younger than this is returned without a request. */
  maxAgeMs: number
  /** Epoch ms. */
  now: () => number
  signal: AbortSignal
  logger: Logger
}

/** Internal: the newest release tag of a source. */
export interface LatestCheck {
  tag: string
  checkedAt: string
  /** Requested now (not the stored result). */
  fresh: boolean
}

export interface ResolvedSeed {
  /** Absolute directory with the seed files. */
  dir: string
  /** Tag, manifest `version`, or `local`. */
  version: string
  manifestSha256: string | null
  /** Offline fallback used. */
  fromCache: boolean
  newerVersion?: string | null
  /** Manifest seeds: what the resolved manifest provides. */
  manifest?: ResolvedManifest
}

export interface SeedParamField {
  key: string
  type: 'string' | 'date' | 'number' | 'boolean'
  description: string | null
}

export interface ResolvedManifest {
  /** Params schema built from the manifest; replaces `SeedDefinition.params`. */
  params: ParamsSchema
  paramKeys: string[]
  /** Type and description per manifest param (the refresh form). Optional for custom resolvers. */
  paramFields?: SeedParamField[]
  refreshOn: string[]
  requires: { pgMajor?: number, extensions: string[] }
  steps: { file: string, mode: 'replace' | 'merge' }[]
  /** Files to copy into `<home>/seed/files/`. */
  files: { refresh: string | null, verify: string | null, manifest: string | null }
  staleQuery: string | null
}

export interface SeedSqlOptions {
  settings?: Record<string, string>
  /** `exec`/`query` only: run inside `BEGIN READ ONLY … ROLLBACK`. */
  readOnly?: boolean
}

export interface SeedImportOptions {
  mode?: 'replace' | 'merge'
  settings?: Record<string, string>
}

export interface SeedDb {
  import: (file: string, options?: SeedImportOptions) => Promise<void>
  exec: (sql: string, options?: SeedSqlOptions) => Promise<void>
  query: <T = Record<string, unknown>>(sql: string, params?: unknown[], options?: SeedSqlOptions) => Promise<T[]>
  /** Temp wire URL while `after` runs; `null` in apply, verify and on the live database. */
  readonly url: string | null
}

export interface SeedHome {
  /** `<home>/seed/files/` with the copies named in `state.files`. */
  filesDir: string
  state: SeedState
}

export interface SeedContext<P = Record<string, unknown>> {
  /** Staging: the resolved seed directory. Live hooks (refresh, isStale, verify): `<home>/seed/files/`. */
  dir: string
  /** Set while staging (apply, verify on the staged instance). */
  resolved?: ResolvedSeed
  /** Set for hooks on the live database after a seed (refresh, isStale, verify); absent while staging. */
  home?: SeedHome
  params: P
  db: SeedDb
  signal: AbortSignal
  progress: ProgressFn
  logger: Logger
}

export interface VerifyRow {
  id: string
  title: string
  ok: boolean
}

export interface DefineSeedInput<P extends ParamsSchema = ParamsSchema> {
  label: string
  /** Stable identity for state and cache; default derived from label. */
  id?: string
  params?: P
  /** Values for params, usually from the consumer config. */
  paramValues?: Partial<ParamsIn<P>>
  refreshOn?: (keyof ParamsOut<P> & string)[]
  /** Default `'refresh'`. */
  auto?: SeedAuto
  after?: SeedAfter
  /** Default true when verify exists. */
  verifyOnSeed?: boolean
  afterTimeoutMs?: number
  /** Deadline for each call of resolve, apply, refresh, isStale and verify. Default 30 minutes. */
  hookTimeoutMs?: number
  resolve: (ctx: ResolveContext) => Promise<{ dir: string, version: string }>
  apply: (ctx: SeedContext<ParamsOut<P>>) => Promise<void>
  refresh?: (ctx: SeedContext<ParamsOut<P>>) => Promise<void>
  isStale?: (ctx: SeedContext<ParamsOut<P>>) => Promise<boolean | null>
  verify?: (ctx: SeedContext<ParamsOut<P>>) => Promise<VerifyRow[]>
}

/* eslint-disable ts/method-signature-style -- method syntax keeps hooks typed for a specific params shape assignable */
export interface SeedDefinition {
  readonly kind: typeof SEED_KIND
  readonly contract: typeof SEED_CONTRACT
  readonly label: string
  readonly sourceId: string
  /** The source has releases and honours `ResolveContext.version` (`--tag`). Unset: no versions. */
  readonly versioned?: boolean
  /** Release tag pinned in the config (`version`); unset for `latest` and sources without versions. */
  readonly pinnedVersion?: string
  readonly params?: ParamsSchema
  readonly paramValues?: Record<string, unknown>
  readonly refreshOn?: readonly string[]
  readonly auto: SeedAuto
  readonly after?: SeedAfter
  readonly verifyOnSeed?: boolean
  readonly afterTimeoutMs?: number
  readonly hookTimeoutMs?: number
  resolve(ctx: ResolveContext): Promise<ResolvedSeed>
  apply(ctx: SeedContext<unknown>): Promise<void>
  refresh?(ctx: SeedContext<unknown>): Promise<void>
  /** `null` = cannot tell (e.g. no stale query). */
  isStale?(ctx: SeedContext<unknown>): Promise<boolean | null>
  verify?(ctx: SeedContext<unknown>): Promise<VerifyRow[]>
  /**
   * Cache root other than the default (tests).
   * @internal
   */
  readonly cacheDir?: string
  /** Internal: newest release of a source with versions (`githubRelease`); `null` when unknown. */
  checkLatest?(ctx: LatestCheckContext): Promise<LatestCheck | null>
}
/* eslint-enable ts/method-signature-style */

export interface SeedState {
  schemaVersion: 1
  sourceId: string
  label: string
  version: string
  manifestSha256: string | null
  params: Record<string, unknown>
  configParams: Record<string, unknown>
  /** Raw manual overrides still in force (before validation, no defaults). */
  overrides: Record<string, unknown>
  paramsHash: string
  /** `params` when `@seed` was taken; reset restores them. Missing in state files of older versions. */
  seedParams?: Record<string, unknown>
  buildKey: string | null
  seededAt: string
  refreshedAt: string | null
  files: { refresh: string | null, verify: string | null, manifest: string | null }
  stale: { query: string | null }
  afterDurationMs?: number | null
  /** `after` changed the user tables or their columns during the seed. Missing (older state files): unknown. */
  afterChangedSchema?: boolean
  /** `false` after an import, snapshot restore or reset replaced the data outside the seed. Missing = `true`. */
  live?: boolean
}

function isFunction(value: unknown): boolean {
  return typeof value === 'function'
}

const fn = z.custom<unknown>(isFunction, 'must be a function')
const optionalFn = fn.optional()

const inputSchema = z.object({
  label: z.string().trim().min(1, 'must be a non-empty string'),
  id: z.string().trim().min(1, 'must be a non-empty string').optional(),
  ...seedOptionFields,
  auto: seedAutoSchema.optional(),
  resolve: fn,
  apply: fn,
  refresh: optionalFn,
  isStale: optionalFn,
  verify: optionalFn,
})

const resolvedSchema = z.object({
  dir: z.string().min(1),
  version: z.string().min(1),
})

function invalid(issues: { key: string, message: string }[]): SidegresError {
  return new SidegresError('CONFIG_INVALID', `Invalid seed definition:\n${issues.map(issue => `  ${issue.key}: ${issue.message}`).join('\n')}`, {
    details: { issues },
  })
}

export function defineSeed<P extends ParamsSchema>(input: DefineSeedInput<P>): SeedDefinition {
  const parsed = inputSchema.safeParse(input)
  if (!parsed.success) {
    throw invalid(parsed.error.issues.map(issue => ({
      key: issue.path.length > 0
        ? issue.path.map(String).join('.')
        : 'definition',
      message: issue.message,
    })))
  }
  const data = parsed.data
  const userResolve = input.resolve

  async function resolve(ctx: ResolveContext): Promise<ResolvedSeed> {
    const result = resolvedSchema.safeParse(await userResolve(ctx))
    if (!result.success) {
      throw new SidegresError('SEED_FAILED', `Seed ${data.label}: resolve must return { dir, version } with non-empty strings`, {
        details: { phase: 'resolve' },
      })
    }
    return {
      dir: isAbsolute(result.data.dir)
        ? result.data.dir
        : resolvePath(ctx.configDir, result.data.dir),
      version: result.data.version,
      manifestSha256: null,
      fromCache: false,
    }
  }

  const definition: SeedDefinition = {
    kind: SEED_KIND,
    contract: SEED_CONTRACT,
    label: data.label,
    sourceId: data.id ?? `custom:${data.label}`,
    auto: data.auto ?? 'refresh',
    resolve,
    apply: input.apply,
    ...(input.params === undefined
      ? {}
      : { params: input.params }),
    ...(data.paramValues === undefined
      ? {}
      : { paramValues: data.paramValues }),
    ...(data.refreshOn === undefined
      ? {}
      : {
          refreshOn: Object.freeze(data.refreshOn),
        }),
    ...(input.after === undefined
      ? {}
      : { after: input.after }),
    ...(data.verifyOnSeed === undefined
      ? {}
      : { verifyOnSeed: data.verifyOnSeed }),
    ...(data.afterTimeoutMs === undefined
      ? {}
      : { afterTimeoutMs: data.afterTimeoutMs }),
    ...(data.hookTimeoutMs === undefined
      ? {}
      : { hookTimeoutMs: data.hookTimeoutMs }),
    ...(input.refresh === undefined
      ? {}
      : { refresh: input.refresh }),
    ...(input.isStale === undefined
      ? {}
      : { isStale: input.isStale }),
    ...(input.verify === undefined
      ? {}
      : { verify: input.verify }),
  }
  return Object.freeze(definition)
}

/** Recognises a definition by brand, never by class: the config may import another copy of the package. */
export function isSeedDefinition(value: unknown): value is SeedDefinition {
  return isSeedShape(value)
}
