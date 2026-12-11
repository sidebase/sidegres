import type { ProcessDeps } from '../home/process.ts'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { dirname, join } from 'pathe'
import { z } from 'zod'
import { SidegresError } from '../errors.ts'
import { ensurePrivateDir, writeFileAtomic } from '../home/index.ts'
import { errorCode, isProcessAlive } from '../home/process.ts'
import { seedCacheDir } from './cacheDir.ts'

const KB = 1024
const MB = KB * 1024
const GB = MB * 1024
const DAY_MS = 24 * 60 * 60 * 1000

export const DEFAULT_SEED_CACHE_MAX_BYTES = 2 * GB
export const DEFAULT_SEED_CACHE_MAX_AGE_DAYS = 30
export const SEED_CACHE_LOCK_STALE_MS = 30_000
export const SEED_CACHE_PARTIAL_MAX_AGE_MS = 60 * 60 * 1000
const RELEASES_PER_SOURCE = 2
const BUILDS_PER_SOURCE = 1
const LOCK_RETRY_MS = 20
const LOCK_TIMEOUT_MS = 2 * SEED_CACHE_LOCK_STALE_MS

const INDEX_FILE = 'index.json'
const LOCK_FILE = 'index.lock'
/** Written into each source directory so a lost index can be rebuilt (the directory name is a hash). */
const SOURCE_FILE = '.source.json'
const LATEST_FILE = 'latest.json'
const PARTIAL_MARKER = '.partial-'
const PARTIAL_NAME = /\.partial-(\d+)-[0-9a-f]+$/
const TRASH_NAME = /^\.trash-(\d+)-[0-9a-f]+$/
const SOURCE_DIR = /^(?:gh|build)-[0-9a-f]{12}$/
const VERSION = /^[\w.-]+$/

const isoDate = z.iso.datetime()
const kindSchema = z.enum(['release', 'build'])

export type SeedCacheKind = z.infer<typeof kindSchema>

/** Also never a leading `-`: tags are passed to `gh` as arguments. */
export function isValidSeedVersion(version: string) {
  return VERSION.test(version) && !version.startsWith('.') && !version.startsWith('-') && !version.includes(PARTIAL_MARKER) && version !== LATEST_FILE
}

/** `path` is informational; a stored path that differs from the derived one makes the index invalid (rebuilt). */
const entrySchema = z.object({
  sourceId: z.string().min(1),
  version: z.string().refine(isValidSeedVersion),
  path: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  createdAt: isoDate,
  lastUsedAt: isoDate,
  kind: kindSchema,
}).refine(entry => entry.path === entryPath(entry.sourceId, entry.version, entry.kind))

export type SeedCacheEntry = z.infer<typeof entrySchema>

const indexSchema = z.object({
  schemaVersion: z.literal(1),
  entries: z.array(entrySchema),
})

type CacheIndex = z.infer<typeof indexSchema>

const sourceFileSchema = z.object({
  sourceId: z.string().min(1),
  kind: kindSchema,
})

const latestSchema = z.object({
  tag: z.string().refine(isValidSeedVersion),
  checkedAt: isoDate,
})

export type SeedLatestCheck = z.infer<typeof latestSchema>

/** `latest.json`; `attemptedAt` is also written when a check fails, so failures are throttled too. No tag before the first success. */
const latestFileSchema = z.object({
  tag: z.string().refine(isValidSeedVersion).optional(),
  checkedAt: isoDate.optional(),
  attemptedAt: isoDate.optional(),
})

const lockSchema = z.object({
  pid: z.number().int().positive(),
  /** Missing in older lock files: this host. */
  host: z.string().optional(),
  startedAt: isoDate,
  id: z.string(),
})

/** Ids of `index.lock` / takeover files this process holds; an own pid without one is a leftover of an earlier process. */
const heldLocks = new Set<string>()

type Env = Record<string, string | undefined>

export interface SeedCacheOptions {
  /** Cache root; default `seedCacheDir(env)`. */
  root?: string
  env?: Env
  /** Epoch ms; default `Date.now`. */
  now?: () => number
  isAlive?: ProcessDeps['isAlive']
}

export interface SeedCacheHit {
  /** Absolute directory holding the cached files. */
  dir: string
  entry: SeedCacheEntry
}

export interface SeedCacheKey {
  sourceId: string
  version: string
  kind?: SeedCacheKind
}

export interface SeedCacheRemoved {
  removedBytes: number
  removedEntries: number
}

export interface SeedCacheUsage {
  bytes: number
  /** `0` = no cap. */
  limitBytes: number
  sources: number
}

export interface SeedCacheLimits {
  maxBytes: number
  maxAgeDays: number
}

const sizeSchema = z.string().trim().regex(/^\d+(?:\.\d+)?\s*(?:[KMG]?B)?$/i)

/** `SIDEGRES_SEED_CACHE_MAX`: bytes or `<n>(KB|MB|GB)`, `0` = no cap. */
export function parseCacheSize(value: string) {
  const parsed = sizeSchema.safeParse(value)
  if (!parsed.success)
    throw new SidegresError('USAGE', `SIDEGRES_SEED_CACHE_MAX must be bytes or <n>KB|MB|GB, got "${value}"`)
  const match = /^([\d.]+)\s*([KMG]?)B?$/i.exec(parsed.data)
  const amount = Number(match?.[1])
  const unit = (match?.[2] ?? '').toUpperCase()
  const factor = unit === 'K'
    ? KB
    : unit === 'M'
      ? MB
      : unit === 'G'
        ? GB
        : 1
  if (amount === 0)
    return 0
  const bytes = Math.floor(amount * factor)
  // Only an explicit 0 means no cap; a positive value must give at least one byte.
  if (bytes < 1 || !Number.isSafeInteger(bytes))
    throw new SidegresError('USAGE', `SIDEGRES_SEED_CACHE_MAX must be 0 or between 1 byte and ${Number.MAX_SAFE_INTEGER} bytes, got "${value}"`)
  return bytes
}

export function seedCacheLimits(env: Env = process.env): SeedCacheLimits {
  const max = env.SIDEGRES_SEED_CACHE_MAX
  const age = env.SIDEGRES_SEED_CACHE_MAX_AGE_DAYS?.trim()
  let maxAgeDays = DEFAULT_SEED_CACHE_MAX_AGE_DAYS
  if (age !== undefined && age !== '') {
    maxAgeDays = Number(age)
    if (!Number.isFinite(maxAgeDays) || maxAgeDays < 0)
      throw new SidegresError('USAGE', `SIDEGRES_SEED_CACHE_MAX_AGE_DAYS must be a non-negative number, got "${age}"`)
  }
  return {
    maxBytes: max === undefined || max === ''
      ? DEFAULT_SEED_CACHE_MAX_BYTES
      : parseCacheSize(max),
    maxAgeDays,
  }
}

export function validateSeedVersion(version: string) {
  if (!isValidSeedVersion(version)) {
    throw new SidegresError('USAGE', `Invalid seed version "${version}": use letters, digits, ".", "_" and "-" (not starting with "." or "-")`, {
      details: { version },
    })
  }
  return version
}

/** `gh-<sha256(sourceId)[0..12]>` (release) or `build-…`; never derived from raw source strings. */
export function seedSourceDirName(sourceId: string, kind: SeedCacheKind = 'release') {
  const hash = createHash('sha256').update(sourceId).digest('hex').slice(0, 12)
  return `${kind === 'release'
    ? 'gh'
    : 'build'}-${hash}`
}

const VERSION_DIR = /^(.+)-([0-9a-f]{8})$/

function versionDigest(version: string) {
  return createHash('sha256').update(version).digest('hex').slice(0, 8)
}

/** `<tag>-<sha256(tag)[0..8]>`: tags that differ only in case get distinct directories on case-insensitive volumes. */
export function seedVersionDirName(version: string) {
  return `${version}-${versionDigest(version)}`
}

/** The exact tag a version directory belongs to; `null` when its digest does not match. */
function versionOfDir(name: string): string | null {
  const match = VERSION_DIR.exec(name)
  const version = match?.[1]
  return version !== undefined && isValidSeedVersion(version) && versionDigest(version) === match?.[2]
    ? version
    : null
}

function entryPath(sourceId: string, version: string, kind: SeedCacheKind) {
  return `${seedSourceDirName(sourceId, kind)}/${seedVersionDirName(version)}`
}

function sameKey(entry: SeedCacheEntry, key: Required<SeedCacheKey>) {
  return entry.sourceId === key.sourceId && entry.version === key.version && entry.kind === key.kind
}

function normalizeKey(key: SeedCacheKey): Required<SeedCacheKey> {
  return {
    sourceId: key.sourceId,
    version: validateSeedVersion(key.version),
    kind: key.kind ?? 'release',
  }
}

async function exists(path: string) {
  try {
    await lstat(path)
    return true
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return false
    throw error
  }
}

async function listDir(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true })
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return []
    throw error
  }
}

/** Sum of regular file sizes below `path`; symlinks are not followed. */
export async function directoryBytes(path: string): Promise<number> {
  let stats
  try {
    stats = await lstat(path)
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return 0
    throw error
  }
  if (stats.isFile())
    return stats.size
  if (!stats.isDirectory())
    return 0
  const children = await listDir(path)
  const sizes = await Promise.all(children.map(child => directoryBytes(join(path, child.name))))
  return sizes.reduce((sum, size) => sum + size, 0)
}

async function readText(file: string) {
  try {
    return await readFile(file, 'utf8')
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return null
    throw error
  }
}

function parseJson<T>(raw: string, schema: z.ZodType<T>): T | null {
  try {
    const result = schema.safeParse(JSON.parse(raw))
    return result.success
      ? result.data
      : null
  }
  catch {
    return null
  }
}

function emptyIndex(): CacheIndex {
  return { schemaVersion: 1, entries: [] }
}

/** `ensurePrivateDir`, with an unsafe directory reported as a seed failure. */
async function ensureCacheDir(dir: string, suggestOverride: boolean) {
  try {
    await ensurePrivateDir(dir)
  }
  catch (error) {
    if (error instanceof SidegresError && error.code === 'REGISTRY_UNSAFE') {
      const hint = suggestOverride
        ? `chmod 700 ${dir} or set SIDEGRES_SEED_CACHE_DIR`
        : `chmod 700 ${dir}`
      throw new SidegresError('SEED_FAILED', `${error.message} Hint: ${hint}.`, {
        details: { dir, phase: 'cache' },
        cause: error,
      })
    }
    throw error
  }
}

/** A directory renamed out of the way under the lock; measured and deleted after it. */
interface Trashed {
  dir: string
  /** A whole source directory: count only its version directories, not metadata files. */
  source: boolean
}

function pidOf(name: string, pattern: RegExp) {
  const match = pattern.exec(name)
  return match?.[1] === undefined
    ? null
    : Number(match[1])
}

async function versionDirBytes(sourceDir: string) {
  let bytes = 0
  for (const child of await listDir(sourceDir)) {
    if (child.isDirectory() && !TRASH_NAME.test(child.name))
      bytes += await directoryBytes(join(sourceDir, child.name))
  }
  return bytes
}

export class SeedCache {
  readonly root: string
  private readonly env: Env
  private readonly now: () => number
  private readonly isAlive: (pid: number) => boolean

  /** The root is the default location, so `SIDEGRES_SEED_CACHE_DIR` is a way out of an unsafe one. */
  private readonly defaultRoot: boolean

  constructor(options: SeedCacheOptions = {}) {
    this.env = options.env ?? process.env
    this.root = options.root ?? seedCacheDir(this.env)
    this.defaultRoot = options.root === undefined && (this.env.SIDEGRES_SEED_CACHE_DIR ?? '') === ''
    this.now = options.now ?? Date.now
    this.isAlive = options.isAlive ?? isProcessAlive
  }

  get limits() {
    return seedCacheLimits(this.env)
  }

  private iso() {
    return new Date(this.now()).toISOString()
  }

  /** Creates the root or fails on an unsafe one (`SEED_FAILED`); call before network work. */
  async ensureRoot() {
    await ensureCacheDir(this.root, this.defaultRoot)
  }

  private entryDir(entry: SeedCacheEntry) {
    return join(this.root, entryPath(entry.sourceId, entry.version, entry.kind))
  }

  private isLivePid(pid: number | null) {
    return pid !== null && (pid === process.pid || this.isAlive(pid))
  }

  private async olderThan(path: string, ms: number, time: 'mtimeMs' | 'ctimeMs' = 'mtimeMs') {
    const stats = await stat(path).catch(() => null)
    return stats !== null && this.now() - stats[time] > ms
  }

  /** Older than 1 h and not owned by a live process (one large file being written does not bump the dir mtime). */
  private async isStalePartial(dir: string, name: string) {
    return !this.isLivePid(pidOf(name, PARTIAL_NAME)) && await this.olderThan(dir, SEED_CACHE_PARTIAL_MAX_AGE_MS)
  }

  /** Renames `dir` to `<parent>/.trash-<pid>-<rand>`; `null` if it is gone. */
  private async trash(dir: string, parent = dirname(dir)): Promise<string | null> {
    const target = join(parent, `.trash-${process.pid}-${randomBytes(4).toString('hex')}`)
    try {
      await rename(dir, target)
      return target
    }
    catch (error) {
      if (errorCode(error) === 'ENOENT')
        return null
      throw error
    }
  }

  /** Measures and deletes this call's trash, then trash left by dead processes or older than 1 h. */
  private async sweep(trashed: Trashed[]) {
    let bytes = 0
    for (const item of trashed) {
      bytes += item.source
        ? await versionDirBytes(item.dir)
        : await directoryBytes(item.dir)
      await rm(item.dir, { recursive: true, force: true })
    }
    const parents = [
      this.root,
      ...(await listDir(this.root))
        .filter(child => child.isDirectory() && SOURCE_DIR.test(child.name))
        .map(child => join(this.root, child.name)),
    ]
    for (const parent of parents) {
      for (const child of await listDir(parent)) {
        const pid = pidOf(child.name, TRASH_NAME)
        if (pid === null || !child.isDirectory())
          continue
        const dir = join(parent, child.name)
        // ctime changes on the rename into the trash; mtime keeps the original directory's time.
        if ((pid !== process.pid && !this.isAlive(pid)) || await this.olderThan(dir, SEED_CACHE_PARTIAL_MAX_AGE_MS, 'ctimeMs'))
          await rm(dir, { recursive: true, force: true })
      }
    }
    return bytes
  }

  /** Entries in the index, e.g. for the newest cached release of a source when offline. */
  async entries(sourceId?: string): Promise<SeedCacheEntry[]> {
    const index = await this.withLock(async () => this.readIndex())
    return index.entries.filter(entry => sourceId === undefined || entry.sourceId === sourceId)
  }

  /** The cached directory, or `null`; a hit touches `lastUsedAt`. */
  async lookup(sourceId: string, version: string, kind: SeedCacheKind = 'release'): Promise<SeedCacheHit | null> {
    const key = normalizeKey({ sourceId, version, kind })
    return this.withLock(async () => {
      const index = await this.readIndex()
      const entry = index.entries.find(candidate => sameKey(candidate, key))
      if (entry === undefined)
        return null
      const dir = this.entryDir(entry)
      if (!await exists(dir)) {
        await this.writeIndex({
          ...index,
          entries: index.entries.filter(candidate => candidate !== entry),
        })
        return null
      }
      const touched = {
        ...entry,
        lastUsedAt: this.iso(),
      }
      await this.writeIndex({
        ...index,
        entries: index.entries.map(candidate => candidate === entry
          ? touched
          : candidate),
      })
      return { dir, entry: touched }
    })
  }

  /**
   * Reserves a private `.partial-<pid>-<rand>` directory under the lock (prune keeps it from then on), fills it outside
   * the lock, then renames it into place. If another process published the same version first, this copy is deleted and
   * the winner returned. `filled`: the returned directory is this call's copy.
   */
  async publish(sourceId: string, version: string, fill: (dir: string) => Promise<void>, kind: SeedCacheKind = 'release'): Promise<SeedCacheHit & { filled: boolean }> {
    const key = normalizeKey({ sourceId, version, kind })
    const sourceDir = join(this.root, seedSourceDirName(key.sourceId, key.kind))
    const partial = join(sourceDir, `${key.version}${PARTIAL_MARKER}${process.pid}-${randomBytes(4).toString('hex')}`)
    const prepare = async () => {
      await this.ensureRoot()
      await ensureCacheDir(sourceDir, this.defaultRoot)
      await this.writeSourceFile(sourceDir, key)
      await mkdir(partial, { mode: 0o700 })
    }
    await this.withLock(async () => {
      try {
        await prepare()
      }
      catch (error) {
        // The source directory can still vanish meanwhile (removed by hand).
        if (errorCode(error) !== 'ENOENT')
          throw error
        await prepare()
      }
    })
    let published = false
    try {
      await fill(partial)
      const bytes = await directoryBytes(partial)
      return await this.withLock(async () => {
        const index = await this.readIndex()
        const path = entryPath(key.sourceId, key.version, key.kind)
        const dir = join(this.root, path)
        const existing = index.entries.find(candidate => sameKey(candidate, key))
        const now = this.iso()
        if (existing !== undefined && await exists(dir)) {
          const touched = { ...existing, lastUsedAt: now }
          await this.writeIndex({
            ...index,
            entries: index.entries.map(candidate => candidate === existing
              ? touched
              : candidate),
          })
          return { dir, entry: touched, filled: false }
        }
        // A complete directory without an entry (index lost or rebuilt meanwhile) is adopted; its name carries the exact tag's digest.
        const adopted = await exists(dir)
        if (!adopted) {
          await rename(partial, dir)
          published = true
        }
        const entry: SeedCacheEntry = {
          sourceId: key.sourceId,
          version: key.version,
          path,
          bytes: adopted
            ? await directoryBytes(dir)
            : bytes,
          createdAt: now,
          lastUsedAt: now,
          kind: key.kind,
        }
        await this.writeIndex({
          ...index,
          entries: [
            ...index.entries.filter(candidate => !sameKey(candidate, key)),
            entry,
          ],
        })
        return { dir, entry, filled: published }
      })
    }
    finally {
      if (!published)
        await rm(partial, { recursive: true, force: true })
    }
  }

  /** Applies the eviction rules; never removes `keep`. */
  async evict(options: { keep?: SeedCacheKey } = {}): Promise<SeedCacheRemoved> {
    const keep = options.keep === undefined
      ? undefined
      : normalizeKey(options.keep)
    const { maxBytes, maxAgeDays } = this.limits
    if (!await exists(this.root))
      return { removedBytes: 0, removedEntries: 0 }
    const { trashed, removedEntries } = await this.withLock(async () => {
      const index = await this.readIndex()
      const now = this.now()
      const doomed = new Set<SeedCacheEntry>()
      const kept = (entry: SeedCacheEntry) => keep !== undefined && sameKey(entry, keep)
      const live = () => index.entries.filter(entry => !doomed.has(entry))

      const groups = new Map<string, SeedCacheEntry[]>()
      for (const entry of index.entries) {
        const group = `${entry.kind}\0${entry.sourceId}`
        groups.set(group, [
          ...groups.get(group) ?? [],
          entry,
        ])
      }
      for (const group of groups.values()) {
        const limit = group[0]?.kind === 'build'
          ? BUILDS_PER_SOURCE
          : RELEASES_PER_SOURCE
        const newestFirst = group.toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        let slots = limit - (newestFirst.some(kept)
          ? 1
          : 0)
        for (const entry of newestFirst) {
          if (kept(entry))
            continue
          if (slots > 0)
            slots -= 1
          else
            doomed.add(entry)
        }
      }

      const maxAgeMs = maxAgeDays * DAY_MS
      for (const entry of live()) {
        if (!kept(entry) && now - Date.parse(entry.lastUsedAt) > maxAgeMs)
          doomed.add(entry)
      }

      if (maxBytes > 0) {
        let total = live().reduce((sum, entry) => sum + entry.bytes, 0)
        const lru = live().filter(entry => !kept(entry)).sort((a, b) => Date.parse(a.lastUsedAt) - Date.parse(b.lastUsedAt))
        for (const entry of lru) {
          if (total <= maxBytes)
            break
          doomed.add(entry)
          total -= entry.bytes
        }
      }

      const remaining = live()
      if (doomed.size > 0)
        await this.writeIndex({ ...index, entries: remaining })
      const trashed: Trashed[] = []
      for (const entry of doomed) {
        const dir = await this.trash(this.entryDir(entry))
        if (dir !== null)
          trashed.push({ dir, source: false })
      }
      trashed.push(...await this.trashLeftovers(remaining))
      return { trashed, removedEntries: doomed.size }
    })
    return { removedBytes: await this.sweep(trashed), removedEntries }
  }

  /** Eviction rules, or with `all` the whole cache. */
  async prune(options: { all?: boolean } = {}): Promise<SeedCacheRemoved> {
    if (options.all !== true)
      return this.evict()
    if (!await exists(this.root))
      return { removedBytes: 0, removedEntries: 0 }
    const { trashed, removedEntries } = await this.withLock(async () => {
      const index = await this.readIndex()
      await this.writeIndex(emptyIndex())
      const trashed: Trashed[] = []
      for (const source of await listDir(this.root)) {
        if (!source.isDirectory() || !SOURCE_DIR.test(source.name))
          continue
        const sourceDir = join(this.root, source.name)
        const children = await listDir(sourceDir)
        const inFlight = new Set<string>()
        for (const child of children) {
          if (child.isDirectory() && PARTIAL_NAME.test(child.name) && !await this.isStalePartial(join(sourceDir, child.name), child.name))
            inFlight.add(child.name)
        }
        if (inFlight.size === 0) {
          const dir = await this.trash(sourceDir, this.root)
          if (dir !== null)
            trashed.push({ dir, source: true })
          continue
        }
        // A publish is filling a partial here: keep the source directory, empty the rest.
        for (const child of children) {
          if (!child.isDirectory() || inFlight.has(child.name) || TRASH_NAME.test(child.name))
            continue
          const dir = await this.trash(join(sourceDir, child.name))
          if (dir !== null)
            trashed.push({ dir, source: false })
        }
        await rm(join(sourceDir, LATEST_FILE), { force: true })
      }
      return { trashed, removedEntries: index.entries.length }
    })
    return { removedBytes: await this.sweep(trashed), removedEntries }
  }

  /** `<source>/latest.json`: the tag `latest` resolved to and when (release sources). Under the lock, like attempts. */
  async writeLatest(sourceId: string, tag: string, requestedAt: string = this.iso()): Promise<SeedLatestCheck> {
    const check = latestSchema.parse({
      tag: validateSeedVersion(tag),
      checkedAt: requestedAt,
    })
    return this.withLock(async () => {
      // Responses can finish out of order: an answer to an earlier request never replaces a later one.
      const stored = await this.readLatestFile(sourceId)
      if (stored?.tag !== undefined && stored.checkedAt !== undefined && Date.parse(stored.checkedAt) > Date.parse(requestedAt))
        return { tag: stored.tag, checkedAt: stored.checkedAt }
      await this.writeLatestFile(sourceId, {
        ...stored,
        ...check,
        attemptedAt: this.iso(),
      })
      return check
    })
  }

  /** Timestamp for `writeLatest`, taken before the request is sent. */
  requestTime(): string {
    return this.iso()
  }

  /** A failed check, caller holds the lock: keeps the last tag, stores the attempt time. */
  private async recordLatestAttempt(sourceId: string): Promise<void> {
    const stored = await this.readLatestFile(sourceId)
    await this.writeLatestFile(sourceId, {
      ...stored,
      attemptedAt: this.iso(),
    })
  }

  /**
   * Under the lock: `false` when the last attempt is younger than `maxAgeMs`, else records a new attempt and returns
   * `true`, so concurrent processes send one request per window.
   */
  async claimLatestAttempt(sourceId: string, maxAgeMs: number): Promise<boolean> {
    return this.withLock(async () => {
      const attemptedAt = await this.readLatestAttempt(sourceId)
      if (attemptedAt !== null && this.now() - attemptedAt < maxAgeMs)
        return false
      await this.recordLatestAttempt(sourceId)
      return true
    })
  }

  /** `null` when missing, invalid or without a successful check. */
  async readLatest(sourceId: string): Promise<SeedLatestCheck | null> {
    const stored = await this.readLatestFile(sourceId)
    return stored?.tag === undefined || stored.checkedAt === undefined
      ? null
      : { tag: stored.tag, checkedAt: stored.checkedAt }
  }

  /** Epoch ms of the last check, successful or not; `null` when unknown. */
  async readLatestAttempt(sourceId: string): Promise<number | null> {
    const stored = await this.readLatestFile(sourceId)
    const times = [stored?.attemptedAt, stored?.checkedAt].filter(time => time !== undefined).map(time => Date.parse(time))
    return times.length === 0
      ? null
      : Math.max(...times)
  }

  private async readLatestFile(sourceId: string): Promise<z.infer<typeof latestFileSchema> | null> {
    const raw = await readText(join(this.root, seedSourceDirName(sourceId), LATEST_FILE))
    return raw === null
      ? null
      : parseJson(raw, latestFileSchema)
  }

  private async writeLatestFile(sourceId: string, content: z.infer<typeof latestFileSchema>): Promise<void> {
    const sourceDir = join(this.root, seedSourceDirName(sourceId))
    const write = async () => {
      await this.ensureRoot()
      await ensureCacheDir(sourceDir, this.defaultRoot)
      await this.writeSourceFile(sourceDir, { sourceId, kind: 'release' })
      await writeFileAtomic(join(sourceDir, LATEST_FILE), `${JSON.stringify(latestFileSchema.parse(content))}\n`)
    }
    try {
      await write()
    }
    catch (error) {
      if (errorCode(error) !== 'ENOENT')
        throw error
      await write()
    }
  }

  /**
   * Lock-free (status polls it): reads `index.json` as written (atomic renames keep it whole). Missing or invalid
   * counts as empty; nothing is rebuilt or written.
   */
  async usage(): Promise<SeedCacheUsage> {
    const limitBytes = this.limits.maxBytes
    const raw = await readText(join(this.root, INDEX_FILE)).catch(() => null)
    const index = raw === null
      ? null
      : parseJson(raw, indexSchema)
    if (index === null)
      return { bytes: 0, limitBytes, sources: 0 }
    return {
      bytes: index.entries.reduce((sum, entry) => sum + entry.bytes, 0),
      limitBytes,
      sources: new Set(index.entries.map(entry => entry.sourceId)).size,
    }
  }

  /** Moves orphan version directories and stale `.partial-*` directories to the trash (under the lock). */
  private async trashLeftovers(entries: SeedCacheEntry[]) {
    const known = new Set(entries.map(entry => entryPath(entry.sourceId, entry.version, entry.kind)))
    const trashed: Trashed[] = []
    for (const source of await listDir(this.root)) {
      if (!source.isDirectory() || !SOURCE_DIR.test(source.name))
        continue
      for (const child of await listDir(join(this.root, source.name))) {
        if (!child.isDirectory() || TRASH_NAME.test(child.name))
          continue
        const path = `${source.name}/${child.name}`
        const dir = join(this.root, path)
        if (child.name.includes(PARTIAL_MARKER)
          ? !await this.isStalePartial(dir, child.name)
          : known.has(path)) {
          continue
        }
        const target = await this.trash(dir)
        if (target !== null)
          trashed.push({ dir: target, source: false })
      }
    }
    return trashed
  }

  private async writeSourceFile(sourceDir: string, key: Pick<Required<SeedCacheKey>, 'sourceId' | 'kind'>) {
    const file = join(sourceDir, SOURCE_FILE)
    const raw = await readText(file)
    if (raw !== null && parseJson(raw, sourceFileSchema)?.sourceId === key.sourceId)
      return
    await writeFileAtomic(file, `${JSON.stringify({ sourceId: key.sourceId, kind: key.kind })}\n`)
  }

  private async readIndex(): Promise<CacheIndex> {
    const raw = await readText(join(this.root, INDEX_FILE))
    if (raw === null)
      return this.rebuildIndex()
    const index = parseJson(raw, indexSchema)
    if (index !== null)
      return index
    const rebuilt = await this.rebuildIndex()
    await this.writeIndex(rebuilt)
    return rebuilt
  }

  /** From the directories: each source directory names its sourceId in `.source.json`; times from the mtime. */
  private async rebuildIndex(): Promise<CacheIndex> {
    const entries: SeedCacheEntry[] = []
    for (const source of await listDir(this.root)) {
      if (!source.isDirectory() || !SOURCE_DIR.test(source.name))
        continue
      const sourceDir = join(this.root, source.name)
      const raw = await readText(join(sourceDir, SOURCE_FILE))
      const info = raw === null
        ? null
        : parseJson(raw, sourceFileSchema)
      if (info === null || seedSourceDirName(info.sourceId, info.kind) !== source.name)
        continue
      for (const child of await listDir(sourceDir)) {
        const version = child.isDirectory() && !child.name.includes(PARTIAL_MARKER) && !child.name.startsWith('.')
          ? versionOfDir(child.name)
          : null
        if (version === null)
          continue
        const dir = join(sourceDir, child.name)
        const stats = await stat(dir)
        const at = new Date(Math.min(stats.mtimeMs, this.now())).toISOString()
        entries.push({
          sourceId: info.sourceId,
          version,
          path: `${source.name}/${child.name}`,
          bytes: await directoryBytes(dir),
          createdAt: at,
          lastUsedAt: at,
          kind: info.kind,
        })
      }
    }
    return { schemaVersion: 1, entries }
  }

  private async writeIndex(index: CacheIndex) {
    await writeFileAtomic(join(this.root, INDEX_FILE), `${JSON.stringify(indexSchema.parse(index), null, 2)}\n`)
  }

  private async withLock<T>(task: () => Promise<T>): Promise<T> {
    await this.ensureRoot()
    const release = await this.acquireLock()
    try {
      return await task()
    }
    finally {
      await release()
    }
  }

  /** A holder on this host is stale only once its process is gone; one on another host after the 30 s lease. */
  private isStaleLock(raw: string, mtimeMs: number) {
    const holder = parseJson(raw, lockSchema)
    if (holder === null)
      return this.now() - mtimeMs > SEED_CACHE_LOCK_STALE_MS
    if (holder.host !== undefined && holder.host !== hostname())
      return this.now() - Date.parse(holder.startedAt) > SEED_CACHE_LOCK_STALE_MS
    if (holder.pid === process.pid)
      return !heldLocks.has(holder.id)
    return !this.isAlive(holder.pid)
  }

  private lockContent(id: string) {
    return `${JSON.stringify({
      pid: process.pid,
      host: hostname(),
      startedAt: this.iso(),
      id,
    })}\n`
  }

  /** `index.lock` by exclusive create, timestamped per attempt. */
  private async acquireLock(): Promise<() => Promise<void>> {
    const file = join(this.root, LOCK_FILE)
    const id = randomUUID()
    const deadline = Date.now() + LOCK_TIMEOUT_MS
    while (true) {
      const content = this.lockContent(id)
      heldLocks.add(id)
      if (await createExclusive(file, content)) {
        return async () => {
          try {
            if (await readText(file) === content)
              await unlink(file).catch(() => {})
          }
          finally {
            heldLocks.delete(id)
          }
        }
      }
      heldLocks.delete(id)
      const raw = await readText(file)
      if (raw !== null) {
        const stats = await stat(file).catch(() => null)
        if (stats !== null && this.isStaleLock(raw, stats.mtimeMs))
          await this.removeStaleLock(file, raw)
      }
      if (Date.now() > deadline) {
        throw new SidegresError('SEED_FAILED', `The seed cache index is locked: ${file}. Remove it if no sidegres process is running.`, {
          details: { file },
        })
      }
      await delay(LOCK_RETRY_MS)
    }
  }

  /** Only the holder of `index.lock.takeover` removes a stale lock, and only if it is still the one judged stale. */
  private async removeStaleLock(file: string, staleRaw: string) {
    const guard = `${file}.takeover`
    const id = randomUUID()
    const claim = this.lockContent(id)
    heldLocks.add(id)
    if (!await createExclusive(guard, claim)) {
      heldLocks.delete(id)
      const guardRaw = await readText(guard)
      const guardStats = await stat(guard).catch(() => null)
      if (guardRaw !== null && guardStats !== null && this.isStaleLock(guardRaw, guardStats.mtimeMs)) {
        const again = await readText(guard)
        if (again === guardRaw)
          await unlink(guard).catch(() => {})
      }
      return
    }
    try {
      if (await readText(file) === staleRaw)
        await unlink(file).catch(() => {})
    }
    finally {
      if (await readText(guard) === claim)
        await unlink(guard).catch(() => {})
      heldLocks.delete(id)
    }
  }
}

const LINK_UNSUPPORTED = new Set([
  'EPERM',
  'ENOSYS',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EXDEV',
])

/** Creates `file` with its full content or returns `false` if it exists (hard link of a written temp file). */
async function createExclusive(file: string, content: string) {
  const temp = `${file}.${process.pid}-${randomUUID()}.tmp`
  await writeFile(temp, content, { flag: 'wx', mode: 0o600 })
  try {
    await link(temp, file)
    return true
  }
  catch (error) {
    if (errorCode(error) === 'EEXIST')
      return false
    if (!LINK_UNSUPPORTED.has(errorCode(error) ?? ''))
      throw error
  }
  finally {
    await unlink(temp).catch(() => {})
  }
  try {
    await writeFile(file, content, { flag: 'wx', mode: 0o600 })
    return true
  }
  catch (error) {
    if (errorCode(error) === 'EEXIST')
      return false
    throw error
  }
}
