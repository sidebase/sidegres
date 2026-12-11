import type { ProcessDeps } from './process.ts'
import { randomUUID } from 'node:crypto'
import { link, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { dirname } from 'pathe'
import { z } from 'zod'
import { asDiskFull, asPermissionDenied, SidegresError } from '../errors.ts'
import { canonicalPath, homePaths, isDatabaseWorkspace } from './paths.ts'
import { mkdirPrivateLeaf } from './privateDir.ts'
import { errorCode, isStaleRecord } from './process.ts'

export type { ProcessDeps }

export const serverInfoSchema = z.object({
  pid: z.number().int().positive(),
  mode: z.enum(['server', 'offline']),
  port: z.number().int().min(0).max(65_535).nullable(),
  hosts: z.array(z.string()),
  controlSocket: z.string().nullable(),
  startedAt: z.iso.datetime(),
  toolVersion: z.string(),
  pgMajor: z.string(),
  instanceId: z.uuid().optional(),
  homeDir: z.string().optional(),
  dataDir: z.string().optional(),
  shutdownFailed: z.literal(true).optional(),
})

export type ServerInfo = z.infer<typeof serverInfoSchema>
type ServerOwner = Pick<ServerInfo, 'pid' | 'startedAt' | 'instanceId'>

export function sameServerOwner(existing: ServerOwner | null, owner: ServerOwner) {
  return existing !== null && existing.pid === owner.pid && existing.startedAt === owner.startedAt && existing.instanceId === owner.instanceId
}

interface LockLocation {
  file: string
  homeDir: string
  dataDir?: string
}

/** Covers waiting for another process's takeover guard (held for a few file operations). */
const MAX_ACQUIRE_ATTEMPTS = 200
const GUARD_RETRY_MS = 10
const MAX_DATA_TAKEOVER_DEPTH = 3
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV'])

function serialize(info: ServerInfo) {
  return `${JSON.stringify(info, null, 2)}\n`
}

function parseInfo(raw: string): ServerInfo | null {
  try {
    const result = serverInfoSchema.safeParse(JSON.parse(raw))
    return result.success
      ? result.data
      : null
  }
  catch {
    return null
  }
}

async function readRaw(file: string) {
  try {
    return await readFile(file, 'utf8')
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return null
    }
    throw error
  }
}

/** `null` if the file is missing or unreadable as `ServerInfo`. */
export async function readServerInfoFile(file: string): Promise<ServerInfo | null> {
  const raw = await readRaw(file)
  return raw === null
    ? null
    : parseInfo(raw)
}

export function readServerInfo(homeDir: string) {
  return readServerInfoFile(homePaths(homeDir).serverInfo)
}

/** Live `server.json` of a home directory, `null` if missing or stale. */
export async function findLiveServer(homeDir: string, deps: ProcessDeps = {}) {
  const info = await readServerInfo(homeDir)
  return info !== null && !isStaleRecord(info, deps)
    ? info
    : null
}

function tempPath(file: string) {
  return `${file}.${process.pid}-${randomUUID()}.tmp`
}

/** Writes a new temp file; on failure (e.g. a full disk, whose error names no path) removes it and names `file`. */
async function writeTemp(temp: string, file: string, content: string, mode: number) {
  try {
    await writeFile(temp, content, { flag: 'wx', mode })
  }
  catch (error) {
    await unlink(temp).catch(() => {})
    throw asDiskFull(error, `while writing ${file}`) ?? asPermissionDenied(error, file) ?? error
  }
}

/** Writes to a temp file and renames it into place. */
export async function writeFileAtomic(file: string, content: string, mode = 0o600) {
  const temp = tempPath(file)
  await writeTemp(temp, file, content, mode)
  try {
    await rename(temp, file)
  }
  catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

async function writeExclusive(file: string, content: string) {
  try {
    await writeFile(file, content, { flag: 'wx', mode: 0o600 })
    return true
  }
  catch (error) {
    if (errorCode(error) === 'EEXIST') {
      return false
    }
    throw error
  }
}

/** Exclusive create with the full content already in place: hard-link a written temp file. */
async function createExclusive(file: string, content: string, mode: 'atomic' | 'home' | 'guard') {
  const temp = tempPath(file)
  await writeTemp(temp, file, content, 0o600)
  try {
    await link(temp, file)
    return true
  }
  catch (error) {
    if (errorCode(error) === 'EEXIST') {
      return false
    }
    if (mode === 'atomic' || !LINK_UNSUPPORTED.has(errorCode(error) ?? '')) {
      throw error
    }
  }
  finally {
    await unlink(temp).catch(() => {})
  }
  if (mode === 'guard') {
    return writeExclusive(file, content)
  }
  // A partially written home record may look stale. Hold the same guard a contender needs to remove it.
  const guard = `${file}.takeover`
  const claim = takeoverClaim()
  if (!await writeExclusive(guard, claim)) {
    return false
  }
  try {
    return await writeExclusive(file, content)
  }
  finally {
    await releaseTakeoverGuard(guard, claim)
  }
}

const guardSchema = z.object({
  pid: z.number().int().positive(),
  startedAt: z.iso.datetime(),
  id: z.string(),
})

function takeoverClaim() {
  return JSON.stringify({
    pid: process.pid,
    startedAt: new Date().toISOString(),
    id: randomUUID(),
  })
}

function parseGuard(raw: string) {
  try {
    const result = guardSchema.safeParse(JSON.parse(raw))
    return result.success
      ? result.data
      : null
  }
  catch {
    return null
  }
}

export async function unlinkIfExists(file: string) {
  await unlink(file).catch((error: unknown) => {
    if (errorCode(error) !== 'ENOENT') {
      throw error
    }
  })
}

async function releaseTakeoverGuard(guard: string, claim: string) {
  if (await readRaw(guard) === claim) {
    await unlinkIfExists(guard)
  }
}

function stuckGuard(location: LockLocation, guard: string, pid?: number) {
  const target = location.dataDir ?? location.homeDir
  const message = pid === undefined
    ? `${target} could not be locked while the takeover guard ${guard} remains. Check its owner before removing it.`
    : `${target} is locked by a stale takeover guard of pid ${pid}. Remove ${guard} and retry.`
  return new SidegresError('HOME_IN_USE', message, {
    details: {
      homeDir: location.homeDir,
      dataDir: location.dataDir,
      mode: 'takeover',
      guard,
      pid,
    },
  })
}

type ParseOwner = (raw: string) => { pid: number, startedAt: string } | null

/** Only the guard holder may delete a stale record whose content still matches. */
async function removeStaleUnderGuard(location: LockLocation, file: string, staleRaw: string, parse: ParseOwner, deps: ProcessDeps, depth = 0): Promise<'removed' | 'busy'> {
  const guard = `${file}.takeover`
  const claim = takeoverClaim()
  const mode = location.dataDir === undefined
    ? 'guard'
    : 'atomic'
  if (!await createExclusive(guard, claim, mode)) {
    const guardRaw = await readRaw(guard)
    if (guardRaw !== null) {
      const holder = parseGuard(guardRaw)
      if (holder !== null && isStaleRecord(holder, deps)) {
        if (location.dataDir === undefined || depth === MAX_DATA_TAKEOVER_DEPTH) {
          throw stuckGuard(location, guard, holder.pid)
        }
        return removeStaleUnderGuard(location, guard, guardRaw, parseGuard, deps, depth + 1)
      }
    }
    return 'busy'
  }
  try {
    const raw = await readRaw(file)
    if (raw === staleRaw) {
      const existing = parse(raw)
      if (existing === null || isStaleRecord(existing, deps)) {
        await unlinkIfExists(file)
      }
    }
    return 'removed'
  }
  finally {
    await releaseTakeoverGuard(guard, claim)
  }
}

function lockInUse(location: LockLocation, info: ServerInfo) {
  const target = location.dataDir ?? location.homeDir
  return new SidegresError('HOME_IN_USE', `${target} is in use by pid ${info.pid} (${info.mode})`, {
    details: {
      homeDir: info.homeDir ?? location.homeDir,
      dataDir: location.dataDir,
      pid: info.pid,
      mode: info.mode,
      port: info.port,
    },
  })
}

export async function acquireFileLock(location: LockLocation, content: string, deps: ProcessDeps = {}) {
  const { file, dataDir } = location
  if (dataDir === undefined) {
    await mkdirPrivateLeaf(dirname(file))
  }
  else {
    await mkdir(dirname(file), { recursive: true })
  }
  const parse = parseInfo
  const mode = dataDir === undefined
    ? 'home'
    : 'atomic'
  for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt++) {
    if (await createExclusive(file, content, mode)) {
      let releasing: Promise<void> | undefined
      async function release() {
        if (await readRaw(file) === content) {
          await unlinkIfExists(file)
        }
      }
      return () => releasing ??= release()
    }
    const raw = await readRaw(file)
    if (raw === null) {
      await delay(GUARD_RETRY_MS)
      continue
    }
    const existing = parse(raw)
    if (existing !== null && !isStaleRecord(existing, deps)) {
      throw lockInUse(location, existing)
    }
    if (await removeStaleUnderGuard(location, file, raw, parse, deps) === 'busy') {
      await delay(GUARD_RETRY_MS)
    }
  }
  const raw = await readRaw(file)
  const existing = raw === null
    ? null
    : parse(raw)
  throw existing !== null && !isStaleRecord(existing, deps)
    ? lockInUse(location, existing)
    : stuckGuard(location, `${file}.takeover`)
}

export interface HomeLock {
  readonly homeDir: string
  readonly info: ServerInfo
  /** Rewrites `server.json`, e.g. with the actual port after listening. Keeps the owner identity. */
  update: (patch: Partial<Omit<ServerInfo, keyof ServerOwner>>) => Promise<void>
  release: () => Promise<void>
}

/** Takes the home directory by creating `server.json` exclusively. */
export async function acquireHome(homeDir: string, info: ServerInfo, deps: ProcessDeps = {}): Promise<HomeLock> {
  if (isDatabaseWorkspace(await canonicalPath(homeDir))) {
    throw new SidegresError('USAGE', `The Sidegres home must be outside swap and upgrade workspaces: ${homeDir}`)
  }
  const file = homePaths(homeDir).serverInfo
  let current = serverInfoSchema.parse(info)
  await acquireFileLock({ file, homeDir }, serialize(current), deps)

  let released = false
  return {
    homeDir,
    get info() {
      return current
    },
    async update(patch) {
      if (released) {
        return
      }
      current = serverInfoSchema.parse({
        ...current,
        ...patch,
        pid: current.pid,
      })
      await writeFileAtomic(file, serialize(current))
    },
    async release() {
      if (released) {
        return
      }
      released = true
      await releaseHome(homeDir, current)
    },
  }
}

/** Removes `server.json` only if it still belongs to `owner`. */
export async function releaseHome(homeDir: string, owner: ServerOwner) {
  const file = homePaths(homeDir).serverInfo
  const existing = await readServerInfoFile(file)
  if (!sameServerOwner(existing, owner)) {
    return
  }
  await unlinkIfExists(file)
}
