import type { Buffer } from 'node:buffer'
import type { ResolvedManifest } from './define.ts'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'pathe'
import { z } from 'zod'
import { SidegresError } from '../errors.ts'
import { SETTING_NAME } from '../transfer/sql/apply.ts'

export const MANIFEST_FILE = 'manifest.json'
/** A manifest is small JSON; anything larger is refused before it is read. */
export const MANIFEST_MAX_BYTES = 1024 * 1024

/** `SEED_MANIFEST_INVALID` for a manifest (file or release asset) over `MANIFEST_MAX_BYTES`. */
export function assertManifestSize(bytes: number, where: string): void {
  if (bytes <= MANIFEST_MAX_BYTES)
    return
  throw new SidegresError('SEED_MANIFEST_INVALID', `Seed manifest ${where} is ${bytes} bytes; the limit is ${MANIFEST_MAX_BYTES} bytes (1 MB)`, {
    details: { file: where, bytes, limitBytes: MANIFEST_MAX_BYTES },
  })
}
export const MANIFEST_CONTRACT = 1

const FILE_NAME = /^[\w.-]+$/
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/

/** A file name without directories; seed state reuses it for the files it keeps. */
export const fileName = z.string().regex(FILE_NAME, 'must be a plain file name').refine(name => name !== '.' && name !== '..', 'must be a plain file name')

const EXTENSION_NAME = /^[a-z_][a-z0-9_]*$/

const assetSchema = z.object({
  name: fileName,
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'must be 64 lowercase hex characters'),
})

export function isValidDate(value: string): boolean {
  const match = DATE.exec(value)
  if (match === null)
    return false
  const [, year, month, day] = match.map(Number)
  if (year === undefined || month === undefined || day === undefined)
    return false
  // PostgreSQL has no year 0; `Date.UTC` maps years 0–99 to 1900–1999.
  if (year === 0)
    return false
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

const dateString = z.string().refine(isValidDate, 'must be a valid date (YYYY-MM-DD)')

const paramSpecSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('string'),
    default: z.string().nullable().optional(),
  }),
  z.object({
    type: z.literal('date'),
    default: dateString.nullable().optional(),
  }),
  z.object({
    type: z.literal('number'),
    default: z.number().nullable().optional(),
  }),
  z.object({
    type: z.literal('boolean'),
    default: z.boolean().nullable().optional(),
  }),
]).and(z.object({
  refresh: z.boolean().optional(),
  description: z.string().optional(),
}))

export type SeedParamSpec = z.infer<typeof paramSpecSchema>

const sectionSchema = z.object({
  contract: z.literal(MANIFEST_CONTRACT),
  requires: z.object({
    extensions: z.array(z.string().regex(EXTENSION_NAME, 'must be an extension name, e.g. pg_trgm')).optional(),
    pgMajor: z.number().int().positive().optional(),
    prismaMigration: z.string().min(1).optional(),
  }).optional(),
  steps: z.array(z.object({
    file: fileName,
    mode: z.enum(['replace', 'merge']),
  })).min(1).superRefine((steps, ctx) => {
    steps.forEach((step, index) => {
      const expected = index === 0
        ? 'replace'
        : 'merge'
      if (step.mode !== expected) {
        ctx.addIssue({
          code: 'custom',
          message: index === 0
            ? 'first step must have mode "replace"'
            : `step ${index} must have mode "merge"`,
          path: [index, 'mode'],
        })
      }
    })
  }),
  refresh: z.object({ file: fileName }).optional(),
  stale: z.object({
    query: z.string().min(1),
  }).optional(),
  verify: z.object({ file: fileName }).optional(),
  params: z.record(z.string().regex(SETTING_NAME, 'must be a custom setting name with prefix, e.g. demo.target_date'), paramSpecSchema).optional(),
})

export type SeedSection = z.infer<typeof sectionSchema>

const manifestSchema = z.looseObject({
  assets: z.array(assetSchema).superRefine((assets, ctx) => {
    const seen = new Set<string>()
    assets.forEach((asset, index) => {
      if (seen.has(asset.name)) {
        ctx.addIssue({
          code: 'custom',
          message: `duplicate asset ${asset.name}`,
          path: [index, 'name'],
        })
      }
      seen.add(asset.name)
    })
  }).optional(),
  version: z.string().min(1).optional(),
  sidegres: sectionSchema,
})

export type SeedManifest = z.infer<typeof manifestSchema>

const contractProbe = z.object({
  sidegres: z.object({
    contract: z.unknown(),
  }),
})

export interface ReadManifestOptions {
  /** Release mode: every referenced file must be listed in `assets`. */
  requireAssets: boolean
}

export interface ReadManifestResult {
  manifest: SeedManifest
  section: SeedSection
  /** sha256 of the raw manifest file. */
  sha256: string
}

function manifestError(file: string, issues: { path: string, message: string }[], hint?: string): SidegresError {
  const lines = issues.map(issue => `  ${issue.path}: ${issue.message}`).join('\n')
  return new SidegresError('SEED_MANIFEST_INVALID', `Invalid seed manifest ${file}:\n${lines}${hint === undefined
    ? ''
    : `\n${hint}`}`, {
    details: { file, issues },
  })
}

function formatPath(path: readonly PropertyKey[]): string {
  return path.length === 0
    ? '(root)'
    : path.map(String).join('.')
}

/** Files referenced by the `sidegres` section, in order, without duplicates. */
export function referencedFiles(section: SeedSection): string[] {
  const files = section.steps.map(step => step.file)
  if (section.refresh !== undefined)
    files.push(section.refresh.file)
  if (section.verify !== undefined)
    files.push(section.verify.file)
  return [
    ...new Set(files),
  ]
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  }
  catch {
    return false
  }
}

function isInside(realDir: string, real: string): boolean {
  const rel = relative(realDir, real)
  return rel !== '' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)
}

/** Whether `path` (links resolved) lies inside `realDir`; `false` when it does not exist. */
async function staysInside(realDir: string, path: string): Promise<boolean> {
  const real = await realpath(path).catch(() => null)
  return real !== null && isInside(realDir, real)
}

/** Why `name` in `dir` must not be opened: it links outside `realDir` or is no regular file. `null`: missing or fine. */
async function unsafeFile(realDir: string, dir: string, name: string): Promise<string | null> {
  const path = join(dir, name)
  const real = await realpath(path).catch(() => null)
  if (real === null)
    return null
  if (!isInside(realDir, real))
    return `${name} resolves outside ${dir}`
  if (!await isFile(path))
    return `${name} is not a regular file`
  return null
}

/** Reads and validates one manifest file, without checking the files it references. */
export async function parseManifestFile(file: string): Promise<ReadManifestResult> {
  let raw: Buffer
  try {
    assertManifestSize((await stat(file)).size, file)
    raw = await readFile(file)
  }
  catch (error) {
    if (error instanceof SidegresError)
      throw error
    throw new SidegresError('SEED_MANIFEST_INVALID', `Seed manifest not found: ${file}`, {
      details: { file },
      cause: error,
    })
  }
  let json: unknown
  try {
    json = JSON.parse(raw.toString('utf8'))
  }
  catch (error) {
    throw new SidegresError('SEED_MANIFEST_INVALID', `Seed manifest ${file} is not valid JSON`, {
      details: { file },
      cause: error,
    })
  }

  const probe = contractProbe.safeParse(json)
  if (probe.success && probe.data.sidegres.contract !== undefined && probe.data.sidegres.contract !== MANIFEST_CONTRACT) {
    throw manifestError(file, [
      {
        path: 'sidegres.contract',
        message: `unsupported contract ${JSON.stringify(probe.data.sidegres.contract)} (this Sidegres supports ${MANIFEST_CONTRACT})`,
      },
    ], 'Update Sidegres to use this seed.')
  }

  const parsed = manifestSchema.safeParse(json)
  if (!parsed.success) {
    throw manifestError(file, parsed.error.issues.map(issue => ({
      path: formatPath(issue.path),
      message: issue.message,
    })))
  }
  return {
    manifest: parsed.data,
    section: parsed.data.sidegres,
    sha256: createHash('sha256').update(raw).digest('hex'),
  }
}

export async function readManifest(dir: string, options: ReadManifestOptions): Promise<ReadManifestResult> {
  const file = join(dir, MANIFEST_FILE)
  const realDir = await realpath(dir)
  const unsafe = await unsafeFile(realDir, dir, MANIFEST_FILE)
  if (unsafe !== null) {
    throw manifestError(file, [
      { path: '(root)', message: unsafe },
    ])
  }
  const result = await parseManifestFile(file)
  const { manifest, section } = result

  const issues: { path: string, message: string }[] = []
  const listed = new Set((manifest.assets ?? []).map(asset => asset.name))
  if (options.requireAssets && manifest.assets === undefined)
    issues.push({ path: 'assets', message: 'required for a release' })
  for (const name of referencedFiles(section)) {
    if (options.requireAssets && manifest.assets !== undefined && !listed.has(name))
      issues.push({ path: 'assets', message: `${name} is referenced but not listed` })
    if (!await isFile(join(dir, name)))
      issues.push({ path: 'sidegres', message: `${name} does not exist in ${dir}` })
    else if (!await staysInside(realDir, join(dir, name)))
      issues.push({ path: 'sidegres', message: `${name} resolves outside ${dir}` })
  }
  if (issues.length > 0)
    throw manifestError(file, issues)

  return result
}

/** What a resolved or home-copied manifest provides to the seed lifecycle. */
export function describeManifest(section: SeedSection): ResolvedManifest {
  const { schema, refreshOn } = paramsSchemaFromManifest(section.params)
  return {
    params: schema,
    paramKeys: Object.keys(section.params ?? {}),
    paramFields: Object.entries(section.params ?? {}).map(([key, spec]) => ({
      key,
      type: spec.type,
      description: spec.description ?? null,
    })),
    refreshOn,
    requires: {
      ...(section.requires?.pgMajor === undefined
        ? {}
        : { pgMajor: section.requires.pgMajor }),
      extensions: section.requires?.extensions ?? [],
    },
    steps: section.steps.map(step => ({ file: step.file, mode: step.mode })),
    files: {
      refresh: section.refresh?.file ?? null,
      verify: section.verify?.file ?? null,
      manifest: MANIFEST_FILE,
    },
    staleQuery: section.stale?.query ?? null,
  }
}

export async function sha256File(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, signal === undefined
    ? {}
    : { signal }))
    hash.update(chunk)
  return hash.digest('hex')
}

/** Checks listed assets (only those in `names` when given) against their sha256; `signal` stops between and during reads. */
export async function verifyAssets(dir: string, manifest: SeedManifest, names?: readonly string[], signal?: AbortSignal): Promise<void> {
  const only = names === undefined
    ? null
    : new Set(names)
  const realDir = await realpath(dir)
  for (const asset of manifest.assets ?? []) {
    if (only !== null && !only.has(asset.name))
      continue
    signal?.throwIfAborted()
    const path = join(dir, asset.name)
    const unsafe = await unsafeFile(realDir, dir, asset.name)
    if (unsafe !== null) {
      throw new SidegresError('SEED_MANIFEST_INVALID', `Seed asset ${unsafe}`, {
        details: { file: asset.name },
      })
    }
    if (!await isFile(path)) {
      throw new SidegresError('SEED_MANIFEST_INVALID', `Seed asset ${asset.name} is listed in the manifest but missing in ${dir}`, {
        details: { file: asset.name },
      })
    }
    const actual = await sha256File(path, signal)
    if (actual !== asset.sha256) {
      throw new SidegresError('SEED_CHECKSUM_MISMATCH', `Seed asset ${asset.name} has sha256 ${actual}, expected ${asset.sha256}`, {
        details: { file: asset.name, expected: asset.sha256, actual },
      })
    }
  }
}

const numberParam = z.union([
  z.number(),
  z.string().trim().min(1).transform(Number),
]).pipe(z.number().finite())

const booleanParam = z.union([
  z.boolean(),
  z.enum(['true', 'false']).transform(value => value === 'true'),
])

function paramSchema(spec: SeedParamSpec): z.ZodType<string | number | boolean, unknown> {
  switch (spec.type) {
    case 'string':
      return z.string()
    case 'date':
      return dateString
    case 'number':
      return numberParam
    case 'boolean':
      return booleanParam
  }
}

export type SeedParamValue = string | number | boolean | null

export interface ManifestParams {
  schema: z.ZodType<Record<string, SeedParamValue | undefined>, Record<string, unknown>>
  refreshOn: string[]
}

/** Builds the runtime params schema; values may be strings (`--set`) and are coerced by `type`. */
export function paramsSchemaFromManifest(params: SeedSection['params']): ManifestParams {
  const shape: Record<string, z.ZodType<SeedParamValue | undefined, unknown>> = {}
  const refreshOn: string[] = []
  for (const [key, spec] of Object.entries(params ?? {})) {
    const base = paramSchema(spec).nullable()
    shape[key] = spec.default === undefined || spec.default === null
      ? base.optional()
      : base.default(spec.default)
    if (spec.refresh === true)
      refreshOn.push(key)
  }
  return {
    schema: z.strictObject(shape),
    refreshOn,
  }
}

export interface ServerCapabilities {
  pgMajor: number
  extensions: readonly string[]
}

export interface SeedRequirements {
  requires?: { pgMajor?: number, extensions?: readonly string[] }
}

export function assertRequirements(section: SeedRequirements, server: ServerCapabilities): void {
  const requires = section.requires
  if (requires === undefined)
    return
  if (requires.pgMajor !== undefined && server.pgMajor < requires.pgMajor) {
    throw new SidegresError('SEED_REQUIREMENT_MISSING', `Seed needs Postgres ${requires.pgMajor} or newer; the server runs Postgres ${server.pgMajor}`, {
      details: { pgMajor: requires.pgMajor, serverPgMajor: server.pgMajor },
    })
  }
  const loaded = new Set(server.extensions)
  const missing = (requires.extensions ?? []).filter(extension => !loaded.has(extension))
  if (missing.length > 0) {
    const flags = missing.filter(extension => EXTENSION_NAME.test(extension)).map(extension => `-x ${extension}`)
    const hint = flags.length === 0
      ? ''
      : `; start the server with ${flags.join(' ')}`
    throw new SidegresError('SEED_REQUIREMENT_MISSING', `Seed needs extension${missing.length > 1
      ? 's'
      : ''} ${missing.join(', ')}${hint}`, {
      details: { extensions: missing },
    })
  }
}
