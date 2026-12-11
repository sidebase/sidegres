import type { Stats } from 'node:fs'
import type { Logger } from '../logger.ts'
import type { SwapPaths } from './paths.ts'
import type { ProcessDeps } from './serverInfo.ts'
import { lstat, mkdir, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { basename, join } from 'pathe'
import { z } from 'zod'
import { SidegresError } from '../errors.ts'
import { swapPaths, upgradeBackupDataPath, upgradeBackupPath, upgradePaths } from './paths.ts'
import { readPgMajor } from './pgVersion.ts'
import { errorCode, isProcessAlive } from './process.ts'

export const LEGACY_LOCK_FILE = '.pglite-server.lock'

async function pathInfo(path: string, inspect: (path: string) => Promise<Stats> = stat) {
  try {
    return await inspect(path)
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return null
    }
    throw error
  }
}

const legacyUpgradeMarkerSchema = z.strictObject({
  major: z.string().regex(/^\d+$/),
  createdAt: z.iso.datetime(),
})
const upgradeMarkerV1Schema = legacyUpgradeMarkerSchema.extend({
  version: z.literal(1),
  dataDir: z.string(),
})
const upgradeMarkerSchema = upgradeMarkerV1Schema.extend({
  version: z.literal(2),
  backupDevice: z.string().regex(/^\d+$/),
  backupInode: z.string().regex(/^\d+$/),
})
const readableUpgradeMarkerSchema = z.union([upgradeMarkerSchema, upgradeMarkerV1Schema, legacyUpgradeMarkerSchema])

/** Claims the work directory for the canonical path held by the upgrade lease. */
export async function recordUpgradeBackup(dataDir: string, major: string, date: Date) {
  const wrapper = upgradeBackupPath(dataDir, major, date)
  try {
    await mkdir(wrapper, { mode: 0o700 })
  }
  catch (error) {
    if (errorCode(error) === 'EEXIST') {
      throw new SidegresError('UPGRADE_FAILED', `Backup already exists at ${wrapper}`, { cause: error })
    }
    throw error
  }
  try {
    const info = await lstat(wrapper, { bigint: true })
    const marker = upgradeMarkerSchema.parse({
      version: 2,
      dataDir,
      major,
      createdAt: date.toISOString(),
      backupDevice: info.dev.toString(),
      backupInode: info.ino.toString(),
    })
    await writeFile(upgradePaths(dataDir).marker, JSON.stringify(marker), { flag: 'wx', mode: 0o600 })
  }
  catch (error) {
    await rmdir(wrapper).catch(() => {})
    throw error
  }
  return upgradeBackupDataPath(dataDir, major, date)
}

async function removeEmptyUpgradeWorkspace(work: string) {
  try {
    await rmdir(work)
    return true
  }
  catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT') {
      return true
    }
    if (code === 'ENOTEMPTY' || code === 'EEXIST') {
      return false
    }
    throw error
  }
}

function upgradeRecoveryError(dataDir: string, work: string, cause?: unknown, backupDir?: string) {
  return new SidegresError('UPGRADE_FAILED', `Could not recover the interrupted upgrade of ${dataDir}. Inspect ${backupDir ?? work} before retrying.`, {
    cause,
    details: { dataDir, backupDir, work },
  })
}

async function readUpgradeMarker(marker: string, dataDir: string) {
  if (!(await pathInfo(marker, lstat))?.isFile()) {
    return null
  }
  try {
    const claim = readableUpgradeMarkerSchema.parse(JSON.parse(await readFile(marker, 'utf8')))
    return !('dataDir' in claim) || claim.dataDir === dataDir
      ? claim
      : null
  }
  catch {
    return null
  }
}

async function ownsBackupWrapper(wrapper: string, claim: z.infer<typeof upgradeMarkerSchema>) {
  try {
    const info = await lstat(wrapper, { bigint: true })
    return info.isDirectory() && info.dev.toString() === claim.backupDevice && info.ino.toString() === claim.backupInode
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return false
    }
    throw error
  }
}

/** Restores an interrupted publication and cleans only staging paths owned by its marker. */
export async function recoverUpgrade(dataDir: string, logger?: Logger): Promise<void> {
  const { work, marker, install, source, staged, dump } = upgradePaths(dataDir)
  const workspace = await pathInfo(work, lstat)
  if (workspace === null) {
    return
  }

  const claim = workspace.isDirectory()
    ? await readUpgradeMarker(marker, dataDir)
    : null
  if (claim === null && workspace.isDirectory() && await removeEmptyUpgradeWorkspace(work)) {
    return
  }
  const live = await pathInfo(dataDir, lstat)
  const liveMajor = live?.isDirectory()
    ? await readPgMajor(dataDir)
    : null
  if (claim === null) {
    if (liveMajor === null) {
      throw upgradeRecoveryError(dataDir, work)
    }
    logger?.warn(`Leaving the upgrade workspace ${work} in place because it has no valid ownership marker`)
    return
  }

  const date = new Date(claim.createdAt)
  const wrapper = upgradeBackupPath(dataDir, claim.major, date)
  const wrapped = upgradeMarkerSchema.safeParse(claim)
  const privateBackup = wrapped.success
    ? wrapped.data
    : null
  const backupDir = privateBackup === null
    ? wrapper
    : upgradeBackupDataPath(dataDir, claim.major, date)
  if (live === null) {
    try {
      if (privateBackup !== null && !await ownsBackupWrapper(wrapper, privateBackup)) {
        throw new Error(`The backup wrapper ${wrapper} could not be verified`)
      }
      if (!(await pathInfo(backupDir, lstat))?.isDirectory() || await readPgMajor(backupDir) !== claim.major) {
        throw new Error(`Missing Postgres ${claim.major} data directory at ${backupDir}`)
      }
      await rename(backupDir, dataDir)
    }
    catch (error) {
      throw upgradeRecoveryError(dataDir, work, error, backupDir)
    }
    logger?.warn(`Restored ${dataDir} from an interrupted upgrade`)
  }
  else if (liveMajor === null) {
    throw upgradeRecoveryError(dataDir, work)
  }

  // Keep the marker until the staging files are gone, so an interrupted cleanup can resume.
  for (const path of [install, source, staged]) {
    if ((await pathInfo(path, lstat))?.isDirectory()) {
      await rm(path, { recursive: true, force: true })
    }
  }
  if ((await pathInfo(dump, lstat))?.isFile()) {
    await unlink(dump)
  }
  if (privateBackup !== null && await ownsBackupWrapper(wrapper, privateBackup)) {
    await removeEmptyUpgradeWorkspace(wrapper)
  }
  await unlink(marker)
  if (!await removeEmptyUpgradeWorkspace(work)) {
    logger?.warn(`Leaving unrecognized files in the upgrade workspace ${work}`)
  }
}

export interface SwapRecovery {
  restoredPrevious: boolean
  removedNext: boolean
  pendingPrevious?: string
}

const swapMarkerSchema = z.object({
  version: z.literal(1),
  dataDir: z.string(),
})

function swapRecoveryError(paths: SwapPaths, message: string, cause?: unknown) {
  return new SidegresError('IMPORT_FAILED', message, {
    cause,
    details: { dataDir: paths.data, previous: paths.previous, workspace: paths.work },
  })
}

async function ownsSwap(paths: SwapPaths) {
  if (!(await pathInfo(paths.work, lstat))?.isDirectory() || !(await pathInfo(paths.marker, lstat))?.isFile()) {
    return false
  }
  const raw = await readFile(paths.marker, 'utf8')
  try {
    const marker = swapMarkerSchema.parse(JSON.parse(raw))
    return marker.dataDir === paths.data
  }
  catch {
    return false
  }
}

/** Reserve an empty workspace before opening a replacement engine. */
export async function beginSwap(dataDir: string) {
  const paths = swapPaths(dataDir)
  try {
    await mkdir(paths.work, { mode: 0o700 })
  }
  catch (error) {
    if (errorCode(error) !== 'EEXIST') {
      throw error
    }
    // Callers hold the data directory and run one swap at a time: a workspace without a previous directory is a stale
    // build of an earlier failed operation (e.g. on a full disk), and goes.
    await discardSwap(dataDir).catch(() => {})
    try {
      await mkdir(paths.work, { mode: 0o700 })
    }
    catch (retryError) {
      if (errorCode(retryError) === 'EEXIST') {
        throw swapRecoveryError(paths, `${paths.work} already exists. Restart Sidegres to recover an interrupted swap. If it remains, inspect or move it aside before retrying.`, retryError)
      }
      throw retryError
    }
  }
  try {
    await writeFile(paths.marker, JSON.stringify({ version: 1, dataDir }), { flag: 'wx', mode: 0o600 })
  }
  catch (error) {
    // A failed write (e.g. ENOSPC) can leave an empty marker; the workspace must not stay behind unowned.
    await unlink(paths.marker).catch(() => {})
    await rmdir(paths.work).catch(() => {})
    throw error
  }
  return paths
}

async function swapDirectory(path: string, paths: SwapPaths) {
  const entry = await pathInfo(path, lstat)
  if (entry && !entry.isDirectory()) {
    throw swapRecoveryError(paths, `${path} is not a real directory. Inspect the swap workspace before retrying.`)
  }
  return entry !== null
}

async function requireSwapDatabase(path: string, paths: SwapPaths) {
  const message = `${path} is incomplete. Inspect ${paths.data} and ${paths.previous} before retrying.`
  try {
    if (!await swapDirectory(path, paths)) {
      throw new Error(`${path} is missing`)
    }
    const version = await pathInfo(join(path, 'PG_VERSION'), lstat)
    const global = await pathInfo(join(path, 'global'), lstat)
    const control = global?.isDirectory()
      ? await pathInfo(join(path, 'global', 'pg_control'), lstat)
      : null
    if (version?.isFile() && /^\d+$/.test(await readPgMajor(path) ?? '') && control?.isFile() && control.size > 0) {
      return
    }
  }
  catch (error) {
    throw swapRecoveryError(paths, message, error)
  }
  throw swapRecoveryError(paths, message)
}

export function verifyLiveSwap(dataDir: string) {
  return requireSwapDatabase(dataDir, swapPaths(dataDir))
}

export async function verifyStagedSwap(dataDir: string) {
  const paths = swapPaths(dataDir)
  if (!await ownsSwap(paths) || !await swapDirectory(paths.next, paths) || await pathInfo(paths.previous, lstat)) {
    throw swapRecoveryError(paths, `Cannot publish the staged database for ${dataDir}. Inspect ${paths.work} before retrying.`)
  }
}

async function removeSwapFiles(paths: SwapPaths, next: boolean, previous: boolean) {
  if (next) {
    await rm(paths.next, { recursive: true, force: true })
  }
  if (previous) {
    await rm(paths.previous, { recursive: true, force: true })
  }
  const entries = await readdir(paths.work)
  if (entries.length === 1 && entries[0] === basename(paths.marker)) {
    await unlink(paths.marker)
    await rmdir(paths.work)
  }
}

/** Removes a build after failure or publication while the live directory is in place. */
export async function discardSwap(dataDir: string, liveVerified = false) {
  const paths = swapPaths(dataDir)
  if (!await ownsSwap(paths)) {
    throw swapRecoveryError(paths, `Cannot clean the swap workspace for ${dataDir}. Inspect ${paths.work} before retrying.`)
  }
  const previous = await swapDirectory(paths.previous, paths)
  if (previous) {
    if (!liveVerified) {
      throw swapRecoveryError(paths, `Verify ${dataDir} before removing ${paths.previous}.`)
    }
    await requireSwapDatabase(paths.data, paths)
  }
  await removeSwapFiles(paths, await swapDirectory(paths.next, paths), previous)
}

/** Restores a verified previous directory if the process died between publications. */
export async function recoverSwap(dataDir: string, logger?: Logger): Promise<SwapRecovery> {
  await recoverUpgrade(dataDir, logger)
  const paths = swapPaths(dataDir)
  const result: SwapRecovery = { restoredPrevious: false, removedNext: false }
  if (!await ownsSwap(paths)) {
    if ((await pathInfo(paths.work, lstat))?.isDirectory()) {
      await rmdir(paths.work).catch((error: unknown) => {
        if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(errorCode(error) ?? '')) {
          throw error
        }
      })
    }
    if (!await pathInfo(dataDir, lstat)) {
      const legacyPrevious = `${dataDir}.previous`
      if (await pathInfo(legacyPrevious, lstat)) {
        throw swapRecoveryError(paths, `${dataDir} is missing and ${legacyPrevious} could belong to an earlier swap. Verify the directory and restore it manually before starting Sidegres.`)
      }
      if (await pathInfo(paths.work, lstat)) {
        throw swapRecoveryError(paths, `${dataDir} is missing and ${paths.work} has no valid ownership marker. Inspect it before starting Sidegres.`)
      }
    }
    return result
  }
  const next = await swapDirectory(paths.next, paths)
  const previous = await swapDirectory(paths.previous, paths)
  const live = await swapDirectory(paths.data, paths)
  if (!live && (next || previous)) {
    if (!previous) {
      throw swapRecoveryError(paths, `${dataDir} is missing and ${paths.work} contains no verified previous database. Inspect it before starting Sidegres.`)
    }
    await requireSwapDatabase(paths.previous, paths)
    await rename(paths.previous, paths.data)
    result.restoredPrevious = true
    logger?.warn(`Restored ${paths.data} from an interrupted swap`)
  }
  if (live && previous) {
    await requireSwapDatabase(paths.data, paths)
    return { ...result, pendingPrevious: paths.previous }
  }
  await removeSwapFiles(paths, next, false)
  result.removedNext = next
  return result
}

/**
 * Lock file of the predecessor script inside the data directory (deprecated, removed in 1.0).
 * Removed if its pid is dead; a live pid throws `HOME_IN_USE`.
 */
export async function removeLegacyLock(dataDir: string, deps: ProcessDeps & { logger?: Logger } = {}) {
  const file = join(dataDir, LEGACY_LOCK_FILE)
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return false
    }
    throw error
  }
  const pid = Number(raw.trim())
  const isAlive = deps.isAlive ?? isProcessAlive
  if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && isAlive(pid)) {
    throw new SidegresError('HOME_IN_USE', `${dataDir} is in use by pid ${pid} (legacy lock file ${LEGACY_LOCK_FILE})`, {
      details: { dataDir, pid, mode: 'legacy' },
    })
  }
  await unlink(file).catch((error: unknown) => {
    if (errorCode(error) !== 'ENOENT') {
      throw error
    }
  })
  deps.logger?.info(`Removed stale legacy lock file ${file} (deprecated)`)
  return true
}
