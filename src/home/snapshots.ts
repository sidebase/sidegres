import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'pathe'
import { z } from 'zod'
import { SidegresError } from '../errors.ts'
import { homePaths } from './paths.ts'
import { errorCode } from './process.ts'

export const CAPTURE_BASELINE = '@capture'
export const SEED_SNAPSHOT = '@seed'
export const PRE_SEED_SNAPSHOT = '@pre-seed'
/** Prefix of the next `@pre-seed`, one per seed attempt; renamed over `@pre-seed` once the swap commits. */
const PRE_SEED_STAGED_PREFIX = '@pre-seed.next-'
const PRE_SEED_STAGED_PATTERN = /^@pre-seed\.next-[0-9a-f]{8}$/
export const RESERVED_SNAPSHOT_NAMES = [
  '@import',
  CAPTURE_BASELINE,
  SEED_SNAPSHOT,
  PRE_SEED_SNAPSHOT,
] as const
export type ReservedSnapshotName = typeof RESERVED_SNAPSHOT_NAMES[number]
const NAME_PATTERN = /^[\w.-]{1,64}$/
const reservedNames: ReadonlySet<string> = new Set(RESERVED_SNAPSHOT_NAMES)

export const snapshotSchema = z.object({
  name: z.string(),
  createdAt: z.iso.datetime(),
  pgMajor: z.string(),
  toolVersion: z.string(),
  sizeBytes: z.number().int().min(0),
  schemaFingerprint: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  tableCount: z.number().int().min(0),
  rowCount: z.number().int().min(0),
  origin: z.enum(['manual', 'import', 'capture', 'seed']),
})

export type Snapshot = z.infer<typeof snapshotSchema>

export const snapshotGenerationSchema = z.union([
  z.uuid(),
  z.string().regex(/^legacy:[0-9a-f]{64}$/),
])
export const snapshotSelectionSchema = z.object({
  snapshot: snapshotSchema,
  generation: snapshotGenerationSchema,
})
export type SnapshotSelection = z.infer<typeof snapshotSelectionSchema>

interface SnapshotRecord extends SnapshotSelection {
  archive: string
}

const snapshotMetaSchema = snapshotSchema.extend({
  archiveId: z.uuid().optional(),
  generation: z.uuid().optional(),
  captureStartedAt: z.iso.datetime().optional(),
}).refine(record => record.captureStartedAt === undefined || (record.name === CAPTURE_BASELINE && record.origin === 'capture'))

export function stagedPreSeedName() {
  return `${PRE_SEED_STAGED_PREFIX}${randomBytes(4).toString('hex')}`
}

export function isStagedPreSeedName(name: string) {
  return PRE_SEED_STAGED_PATTERN.test(name)
}

export function isReservedSnapshotName(name: string) {
  return reservedNames.has(name) || PRE_SEED_STAGED_PATTERN.test(name)
}

/** `NAME_INVALID` unless `name` matches the pattern; reserved `@` names only with `allowReserved` (internal callers). */
export function checkSnapshotName(name: string, options: { allowReserved?: boolean } = {}) {
  if (NAME_PATTERN.test(name) && name !== '.' && name !== '..') {
    return
  }
  if (isReservedSnapshotName(name)) {
    if (options.allowReserved) {
      return
    }
    throw new SidegresError('NAME_INVALID', `${name} is reserved for sidegres; choose a name without @`, {
      details: { name },
    })
  }
  throw new SidegresError('NAME_INVALID', `Invalid snapshot name ${JSON.stringify(name)}: use 1 to 64 letters, digits, '.', '_' or '-'`, {
    details: { name },
  })
}

export function snapshotFiles(homeDir: string, name: string, archiveId?: string) {
  const dir = homePaths(homeDir).snapshots
  const archiveName = archiveId === undefined
    ? `${name}.tgz`
    : `${name}@${archiveId}.tgz`
  return {
    dir,
    archive: join(dir, archiveName),
    meta: join(dir, `${name}.json`),
  }
}

async function exists(path: string, inspect = stat) {
  try {
    await inspect(path)
    return true
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return false
    }
    throw error
  }
}

export async function hasLegacySnapshotFiles(homeDir: string, name: string) {
  const { archive, meta } = snapshotFiles(homeDir, name)
  return await exists(meta, lstat) || await snapshotFileForMutation(archive)
}

async function snapshotFileForMutation(path: string, inspect = lstat) {
  if (!await exists(path, inspect)) {
    return false
  }
  if (!(await readdir(dirname(path))).includes(basename(path))) {
    throw new SidegresError('NAME_INVALID', `Snapshot file ${path} resolves to another name. Use its exact spelling.`, {
      details: { path },
    })
  }
  return true
}

interface SnapshotReadOptions {
  forMutation?: boolean
}

function parseSnapshotMetadata(raw: string) {
  try {
    const result = snapshotMetaSchema.safeParse(JSON.parse(raw))
    return result.success
      ? result.data
      : null
  }
  catch {
    return null
  }
}

/** Missing metadata is undefined. Invalid metadata is null. */
export async function readSnapshotMetadata(homeDir: string, name: string, options: SnapshotReadOptions = {}) {
  const { meta } = snapshotFiles(homeDir, name)
  if (options.forMutation && !await snapshotFileForMutation(meta)) {
    return undefined
  }
  let raw: string
  try {
    raw = await readFile(meta, 'utf8')
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return undefined
    }
    throw error
  }
  const record = parseSnapshotMetadata(raw)
  if (record && record.name !== name) {
    if (options.forMutation) {
      throw new SidegresError('NAME_INVALID', `Snapshot metadata at ${meta} belongs to ${JSON.stringify(record.name)}. Check the name before retrying.`, {
        details: { path: meta, name, existingName: record.name },
      })
    }
    return null
  }
  return record
}

async function legacyGeneration(meta: string, archive: string, record: z.infer<typeof snapshotMetaSchema>) {
  const hash = createHash('sha256').update(JSON.stringify(record))
  const files = await Promise.all([
    stat(meta, { bigint: true }),
    stat(archive, { bigint: true }),
  ])
  for (const { dev, ino, size, mtimeNs, ctimeNs } of files) {
    hash.update(`:${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`)
  }
  return `legacy:${hash.digest('hex')}`
}

/** Resolves the archive named by the published metadata. */
export async function readSnapshotRecord(homeDir: string, name: string, options: SnapshotReadOptions = {}): Promise<SnapshotRecord | null> {
  let record = await readSnapshotMetadata(homeDir, name, options)
  if (!record) {
    return null
  }
  const archiveExists = options.forMutation
    ? (path: string) => snapshotFileForMutation(path, stat)
    : (path: string) => exists(path).catch(() => false)
  let { archive } = snapshotFiles(homeDir, name, record.archiveId)
  if (!await archiveExists(archive)) {
    // An overwrite can retire the old archive after a status reader saw its metadata.
    const replacement = await readSnapshotMetadata(homeDir, name, options)
    if (!replacement || replacement.archiveId === record.archiveId) {
      return null
    }
    record = replacement
    archive = snapshotFiles(homeDir, name, record.archiveId).archive
    if (!await archiveExists(archive)) {
      return null
    }
  }
  const { archiveId: _, captureStartedAt: _captureStartedAt, generation, ...snapshot } = record
  try {
    return {
      snapshot,
      archive,
      generation: generation ?? await legacyGeneration(snapshotFiles(homeDir, name).meta, archive, record),
    }
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return null
    }
    throw error
  }
}

/** `null` if missing or unreadable. */
export async function readSnapshot(homeDir: string, name: string): Promise<Snapshot | null> {
  return (await readSnapshotRecord(homeDir, name))?.snapshot ?? null
}

export function snapshotNotFound(name: string) {
  return new SidegresError('SNAPSHOT_NOT_FOUND', `No snapshot named ${name}`, {
    details: { name },
  })
}

/** `SNAPSHOT_NOT_FOUND`; names the metadata file when it exists but cannot be read. */
export async function missingSnapshot(homeDir: string, name: string) {
  const { meta } = snapshotFiles(homeDir, name)
  const damaged = await readSnapshotMetadata(homeDir, name).then(record => record === null, () => true)
  return damaged
    ? new SidegresError('SNAPSHOT_NOT_FOUND', `Snapshot ${name} cannot be read: ${meta} is damaged or not snapshot metadata. Remove it, or save the snapshot again.`, {
        details: { name, path: meta },
      })
    : snapshotNotFound(name)
}

/** Metadata files that exist but cannot be read as snapshot metadata (truncated, edited, unreadable); `list` skips them. */
export async function findDamagedSnapshots(homeDir: string): Promise<string[]> {
  let entries: string[]
  try {
    entries = await readdir(homePaths(homeDir).snapshots)
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return []
    }
    throw error
  }
  const damaged: string[] = []
  for (const entry of entries.filter(name => name.endsWith('.json')).sort()) {
    const name = entry.slice(0, -'.json'.length)
    if (await readSnapshotMetadata(homeDir, name).then(record => record === null, () => true)) {
      damaged.push(snapshotFiles(homeDir, name).meta)
    }
  }
  return damaged
}

export async function inspectSnapshot(homeDir: string, name: string): Promise<SnapshotSelection> {
  checkSnapshotName(name, { allowReserved: true })
  const record = await readSnapshotRecord(homeDir, name)
  if (record === null) {
    throw await missingSnapshot(homeDir, name)
  }
  return { snapshot: record.snapshot, generation: record.generation }
}

async function listSnapshotRecords(homeDir: string) {
  let entries: string[]
  try {
    entries = await readdir(homePaths(homeDir).snapshots)
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return []
    }
    throw error
  }
  const records: SnapshotRecord[] = []
  for (const entry of entries) {
    if (!entry.endsWith('.json')) {
      continue
    }
    // One unreadable file (EACCES) must not hide the others: `findDamagedSnapshots` names it.
    const record = await readSnapshotRecord(homeDir, entry.slice(0, -'.json'.length)).catch(() => null)
    if (record) {
      records.push(record)
    }
  }
  return records.sort(({ snapshot: a }, { snapshot: b }) => a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name))
}

/** Valid snapshots, oldest first. */
export async function listSnapshots(homeDir: string): Promise<Snapshot[]> {
  return (await listSnapshotRecords(homeDir)).map(({ snapshot }) => snapshot)
}

/** Valid snapshots with their generations, oldest first. */
export async function listSnapshotSelections(homeDir: string): Promise<SnapshotSelection[]> {
  return (await listSnapshotRecords(homeDir)).map(({ snapshot, generation }) => ({ snapshot, generation }))
}

export async function latestSnapshotSelection(homeDir: string): Promise<SnapshotSelection | null> {
  const record = (await listSnapshotRecords(homeDir)).at(-1)
  return record === undefined
    ? null
    : { snapshot: record.snapshot, generation: record.generation }
}

export async function ensureSnapshotDir(homeDir: string) {
  await mkdir(homePaths(homeDir).snapshots, { recursive: true, mode: 0o700 })
}

/** Written last and atomically: the snapshot exists from this moment. */
export async function writeSnapshotMeta(homeDir: string, snapshot: Snapshot, options: { archiveId?: string, captureStartedAt?: string, beforePublish?: () => void } = {}) {
  const { meta } = snapshotFiles(homeDir, snapshot.name)
  const record = snapshotMetaSchema.parse({
    ...snapshot,
    archiveId: options.archiveId,
    generation: randomUUID(),
    captureStartedAt: options.captureStartedAt,
  })
  const temp = `${meta}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    options.beforePublish?.()
    await rename(temp, meta)
  }
  catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/** Metadata first, so a half-deleted snapshot is never listed. Returns `false` if it did not exist. */
export async function deleteSnapshot(homeDir: string, name: string) {
  const { meta } = snapshotFiles(homeDir, name)
  const record = await readSnapshotMetadata(homeDir, name, { forMutation: true })
  const { archive } = snapshotFiles(homeDir, name, record?.archiveId)
  const archiveExists = await snapshotFileForMutation(archive)
  const existed = archiveExists || await exists(meta)
  await rm(meta, { force: true })
  await rm(archive, { force: true })
  return existed
}

/**
 * Replaces `to` with `from`: the archive is linked under `to`, then `to`'s metadata is published atomically. Until then
 * both snapshots stay intact; afterwards `from` and `to`'s previous archive are removed (failures only warned).
 */
export async function renameSnapshot(homeDir: string, from: string, to: string, warn: (message: string) => void): Promise<void> {
  const source = await readSnapshotRecord(homeDir, from, { forMutation: true })
  if (source === null) {
    throw snapshotNotFound(from)
  }
  const previous = await readSnapshotMetadata(homeDir, to, { forMutation: true })
  const archiveId = randomUUID()
  const { archive } = snapshotFiles(homeDir, to, archiveId)
  await link(source.archive, archive)
  try {
    await writeSnapshotMeta(homeDir, { ...source.snapshot, name: to }, { archiveId })
  }
  catch (error) {
    await rm(archive, { force: true }).catch(() => {})
    throw error
  }
  const cleanup = async (path: string) => {
    await rm(path, { force: true }).catch((error: unknown) => {
      warn(`Could not remove ${path}: ${error instanceof Error
        ? error.message
        : String(error)}`)
    })
  }
  if (previous) {
    await cleanup(snapshotFiles(homeDir, to, previous.archiveId).archive)
  }
  await cleanup(snapshotFiles(homeDir, from).meta)
  await cleanup(source.archive)
}
