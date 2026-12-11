import type { ResolveContext, ResolvedManifest, ResolvedSeed, SeedAfter, SeedAuto, SeedContext, SeedDefinition, VerifyRow } from '../define.ts'
import { createReadStream } from 'node:fs'
import { join } from 'pathe'
import { z } from 'zod'
import { SidegresError } from '../../errors.ts'
import { readScript } from '../../transfer/index.ts'
import { defineSeed } from '../define.ts'
import { describeManifest, readManifest, referencedFiles, verifyAssets } from '../manifest.ts'
import { toSettings } from '../params.ts'

export type ManifestParamValue = string | number | boolean | null

export interface ManifestSeedOptions {
  /** Config values; keys = manifest param names. */
  params?: Record<string, ManifestParamValue>
  auto?: SeedAuto
  after?: SeedAfter
  verifyOnSeed?: boolean
  afterTimeoutMs?: number
  hookTimeoutMs?: number
}

export interface LocatedSeed {
  dir: string
  /** Fallback when the manifest has no `version`; in release mode always the version (the tag). */
  version: string
  /** Release mode: every referenced file must be listed in `assets`; only those are verified; `version` wins. */
  requireAssets: boolean
  fromCache?: boolean
  newerVersion?: string | null
  /** The assets were hashed by this call's own download; the checksum pass is skipped. */
  verified?: boolean
}

export interface ManifestSeedInput {
  label: string
  sourceId: string
  /** Locates the seed directory; the manifest is read and checked here. */
  locate: (ctx: ResolveContext) => Promise<LocatedSeed>
  options?: ManifestSeedOptions
  /** Releases: `ResolveContext.version` (`--tag`) is honoured. */
  versioned?: boolean
}

const paramsObject = z.record(z.string(), z.unknown())

const verifyRows = z.array(z.object({
  id: z.union([
    z.string(),
    z.number(),
  ]).transform(String),
  title: z.string(),
  ok: z.boolean(),
}))

const staleRows = z.array(z.record(z.string(), z.unknown())).length(1)

function manifestInvalid(message: string, details: Record<string, unknown> = {}): SidegresError {
  return new SidegresError('SEED_MANIFEST_INVALID', message, { details })
}

function settingsOf(params: unknown): Record<string, string> {
  const parsed = paramsObject.safeParse(params ?? {})
  if (!parsed.success)
    throw new SidegresError('SEED_PARAM_INVALID', 'Seed params must be an object')
  return toSettings(parsed.data)
}

/** Exactly one statement: verify runs read-only and returns rows. */
async function readSingleStatement(file: string): Promise<string> {
  let statement: string | null = null
  for await (const item of readScript(createReadStream(file, { encoding: 'utf8' }))) {
    if (item.kind === 'copy')
      throw manifestInvalid(`Seed verify file ${file} must not contain COPY`, { file })
    if (statement !== null)
      throw manifestInvalid(`Seed verify file ${file} must contain exactly one statement, found more`, { file })
    statement = item.sql
  }
  if (statement === null)
    throw manifestInvalid(`Seed verify file ${file} must contain exactly one statement, found none`, { file })
  return statement
}

/** A `SeedDefinition` whose hooks run the manifest `sidegres` section. */
export function manifestSeed(input: ManifestSeedInput): SeedDefinition {
  const options = input.options ?? {}

  async function resolve(ctx: ResolveContext): Promise<ResolvedSeed> {
    const located = await input.locate(ctx)
    ctx.progress('checksum')
    const { manifest, section, sha256 } = await readManifest(located.dir, { requireAssets: located.requireAssets })
    if (located.verified !== true) {
      await verifyAssets(located.dir, manifest, located.requireAssets
        ? referencedFiles(section)
        : undefined, ctx.signal)
    }
    return {
      dir: located.dir,
      version: located.requireAssets
        ? located.version
        : manifest.version ?? located.version,
      manifestSha256: sha256,
      fromCache: located.fromCache ?? false,
      ...(located.newerVersion === undefined
        ? {}
        : { newerVersion: located.newerVersion }),
      manifest: describeManifest(section),
    }
  }

  function resolvedManifest(ctx: SeedContext<unknown>): { dir: string, manifest: ResolvedManifest } {
    const manifest = ctx.resolved?.manifest
    if (ctx.resolved === undefined || manifest === undefined)
      throw new SidegresError('INTERNAL_ERROR', `Seed ${input.label}: staging hooks need the resolved manifest in the context`)
    return { dir: ctx.resolved.dir, manifest }
  }

  /** The live copy (`<home>/seed/files/`) after a seed, else the resolved directory while staging. */
  function fileFor(ctx: SeedContext<unknown>, kind: 'refresh' | 'verify'): string | null {
    if (ctx.home !== undefined) {
      const name = ctx.home.state.files[kind]
      return name === null
        ? null
        : join(ctx.home.filesDir, name)
    }
    const { dir, manifest } = resolvedManifest(ctx)
    const name = manifest.files[kind]
    return name === null
      ? null
      : join(dir, name)
  }

  async function apply(ctx: SeedContext<unknown>): Promise<void> {
    const { dir, manifest } = resolvedManifest(ctx)
    const settings = settingsOf(ctx.params)
    for (const step of manifest.steps)
      await ctx.db.import(join(dir, step.file), { mode: step.mode, settings })
  }

  async function refresh(ctx: SeedContext<unknown>): Promise<void> {
    const file = fileFor(ctx, 'refresh')
    if (file === null)
      throw new SidegresError('SEED_NO_REFRESH', `Seed ${input.label} has no refresh step`)
    await ctx.db.import(file, {
      mode: 'merge',
      settings: settingsOf(ctx.params),
    })
  }

  async function isStale(ctx: SeedContext<unknown>): Promise<boolean | null> {
    const query = ctx.home !== undefined
      ? ctx.home.state.stale.query
      : resolvedManifest(ctx).manifest.staleQuery
    if (query === null)
      return null
    const rows = staleRows.safeParse(await ctx.db.query(query, [], {
      settings: settingsOf(ctx.params),
      readOnly: true,
    }))
    const values = rows.success
      ? Object.values(rows.data[0] ?? {})
      : []
    const [value] = values
    if (values.length !== 1 || typeof value !== 'boolean')
      throw manifestInvalid(`Seed ${input.label}: stale query must return one row with one boolean column`)
    return value
  }

  async function verify(ctx: SeedContext<unknown>): Promise<VerifyRow[]> {
    const file = fileFor(ctx, 'verify')
    if (file === null)
      throw new SidegresError('SEED_NO_VERIFY', `Seed ${input.label} has no verify step`)
    const statement = await readSingleStatement(file)
    const rows = verifyRows.safeParse(await ctx.db.query(statement, [], {
      settings: settingsOf(ctx.params),
      readOnly: true,
    }))
    if (!rows.success)
      throw manifestInvalid(`Seed ${input.label}: verify must return rows with columns id, title, ok (boolean)`, { file })
    return rows.data
  }

  const base = defineSeed({
    label: input.label,
    id: input.sourceId,
    ...(options.params === undefined
      ? {}
      : { paramValues: options.params }),
    ...(options.auto === undefined
      ? {}
      : { auto: options.auto }),
    ...(options.after === undefined
      ? {}
      : { after: options.after }),
    ...(options.verifyOnSeed === undefined
      ? {}
      : { verifyOnSeed: options.verifyOnSeed }),
    ...(options.afterTimeoutMs === undefined
      ? {}
      : { afterTimeoutMs: options.afterTimeoutMs }),
    ...(options.hookTimeoutMs === undefined
      ? {}
      : { hookTimeoutMs: options.hookTimeoutMs }),
    // Validation only: defineSeed's resolve wrapper would drop the manifest hash and cache flag, so it is replaced below.
    resolve: async () => ({ dir: '.', version: 'unused' }),
    apply,
    refresh,
    isStale,
    verify,
  })
  return Object.freeze({
    ...base,
    ...(input.versioned === true
      ? { versioned: true }
      : {}),
    resolve,
  })
}
