import type { Logger } from '../logger.ts'
import type { ResolvedManifest, SeedHome, SeedState } from './define.ts'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'pathe'
import { z } from 'zod'
import { errorCode, mkdirPrivateLeaf, seedDir, seedFilesDir, seedStateFile, writeFileAtomic } from '../home/index.ts'
import { describeManifest, fileName, parseManifestFile } from './manifest.ts'

const values = z.record(z.string(), z.unknown())

export const seedStateSchema = z.object({
  schemaVersion: z.literal(1),
  sourceId: z.string(),
  label: z.string(),
  version: z.string(),
  manifestSha256: z.string().nullable(),
  params: values,
  configParams: values,
  overrides: values,
  paramsHash: z.string(),
  seedParams: values.optional(),
  buildKey: z.string().nullable(),
  seededAt: z.iso.datetime(),
  refreshedAt: z.iso.datetime().nullable(),
  files: z.object({
    refresh: fileName.nullable(),
    verify: fileName.nullable(),
    manifest: fileName.nullable(),
  }),
  stale: z.object({
    query: z.string().nullable(),
  }),
  afterDurationMs: z.number().nonnegative().nullable().optional(),
  afterChangedSchema: z.boolean().optional(),
  live: z.boolean().optional(),
}) satisfies z.ZodType<SeedState>

/** The data was replaced outside the seed since this state was written. */
export function isDetached(state: SeedState): boolean {
  return state.live === false
}

/** `null` when missing; an unreadable or invalid file also gives `null` and one warning. */
export async function readSeedState(homeDir: string, logger: Logger): Promise<SeedState | null> {
  const file = seedStateFile(homeDir)
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return null
    logger.warn(`Ignoring seed state ${file}: ${error instanceof Error
      ? error.message
      : String(error)}`)
    return null
  }
  let json: unknown
  try {
    json = JSON.parse(raw)
  }
  catch {
    logger.warn(`Ignoring seed state ${file}: not valid JSON`)
    return null
  }
  const result = seedStateSchema.safeParse(json)
  if (!result.success) {
    const issue = result.error.issues[0]
    const where = issue === undefined || issue.path.length === 0
      ? ''
      : ` (${issue.path.map(String).join('.')}: ${issue.message})`
    logger.warn(`Ignoring seed state ${file}: invalid content${where}`)
    return null
  }
  return result.data
}

const LEFTOVER = /^files\.[\w-]+\.(?:tmp|old)$/
/** A seed's staged file copies; removed as leftovers only once older than `STAGING_MAX_AGE_MS` (a seed may still own them). */
const STAGING_SUFFIX = '.staging'
const STAGING = /^files\.[\w-]+\.staging$/
const STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** Creates `<home>/seed/` and removes leftovers of an interrupted file commit (restoring `files/` if only `.old` survived). */
async function ensureSeedDir(homeDir: string): Promise<void> {
  await mkdir(homeDir, { recursive: true })
  const dir = seedDir(homeDir)
  await mkdirPrivateLeaf(dir)
  const leftovers = (await readdir(dir)).filter(name => LEFTOVER.test(name))
  const target = seedFilesDir(homeDir)
  const old = leftovers.find(name => name.endsWith('.old'))
  if (old !== undefined && !existsSync(target)) {
    await rename(join(dir, old), target)
    leftovers.splice(leftovers.indexOf(old), 1)
  }
  for (const name of leftovers)
    await rm(join(dir, name), { recursive: true, force: true })
  for (const name of (await readdir(dir)).filter(entry => STAGING.test(entry))) {
    const stats = await stat(join(dir, name)).catch(() => null)
    if (stats !== null && Date.now() - stats.mtimeMs > STAGING_MAX_AGE_MS)
      await rm(join(dir, name), { recursive: true, force: true })
  }
}

/** Atomic (temp file + rename); `<home>/seed/` is owner-only. */
export async function writeSeedState(homeDir: string, state: SeedState): Promise<void> {
  const parsed = seedStateSchema.parse(state)
  await ensureSeedDir(homeDir)
  await writeFileAtomic(seedStateFile(homeDir), `${JSON.stringify(parsed, null, 2)}\n`)
}

export interface SeedFileNames {
  refresh?: string | null
  verify?: string | null
  /** Manifest seeds: `manifest.json`, so the params schema can be rebuilt without the source. */
  manifest?: string | null
}

function optionalName(name: string | null | undefined): string | null {
  return name === undefined || name === null
    ? null
    : fileName.parse(name)
}

export interface StagedSeedFiles {
  /** Replaces `<home>/seed/files/` with the staged copies. */
  commit: () => Promise<SeedState['files']>
  /** Removes the staged copies; a no-op after `commit`. */
  discard: () => Promise<void>
}

/**
 * Copies the given files from `resolvedDir` into a staging dir under `<home>/seed/`, so a seed can take them before it
 * replaces the database and publish them afterwards without reading the source again.
 */
export async function stageSeedFiles(homeDir: string, resolvedDir: string, files: SeedFileNames): Promise<StagedSeedFiles> {
  const names = {
    refresh: optionalName(files.refresh),
    verify: optionalName(files.verify),
    manifest: optionalName(files.manifest),
  }
  await ensureSeedDir(homeDir)
  const target = seedFilesDir(homeDir)
  const staging = `${target}.${randomUUID()}${STAGING_SUFFIX}`
  await mkdirPrivateLeaf(staging)
  const discard = () => rm(staging, { recursive: true, force: true })
  try {
    for (const name of new Set([names.refresh, names.verify, names.manifest])) {
      if (name !== null)
        await copyFile(join(resolvedDir, name), join(staging, name))
    }
  }
  catch (error) {
    await discard().catch(() => {})
    throw error
  }
  return {
    discard,
    async commit() {
      const old = `${target}.${randomUUID()}.old`
      try {
        await rename(target, old)
      }
      catch (error) {
        if (errorCode(error) !== 'ENOENT')
          throw error
      }
      await rename(staging, target)
      await rm(old, { recursive: true, force: true })
      return names
    },
  }
}

/** Removes `<home>/seed/` (state and file copies). */
export async function removeSeedState(homeDir: string): Promise<void> {
  await rm(seedDir(homeDir), { recursive: true, force: true })
}

/** The manifest copied into `<home>/seed/files/`; `null` for custom seeds (no copy). */
export async function loadHomeManifest(home: SeedHome): Promise<ResolvedManifest | null> {
  const name = home.state.files.manifest
  if (name === null)
    return null
  const { section } = await parseManifestFile(join(home.filesDir, name))
  return describeManifest(section)
}
