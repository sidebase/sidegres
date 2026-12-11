import { lstat, mkdir } from 'node:fs/promises'
import process from 'node:process'
import { dirname } from 'pathe'
import { SidegresError } from '../errors.ts'
import { errorCode } from './process.ts'

export interface PrivateDirDeps {
  platform?: NodeJS.Platform
  /** Default `process.getuid()`. */
  uid?: number
}

function ownUid(deps: PrivateDirDeps) {
  if ((deps.platform ?? process.platform) === 'win32') {
    return null
  }
  return deps.uid ?? process.getuid?.() ?? null
}

function unsafe(dir: string, reason: string) {
  return new SidegresError('REGISTRY_UNSAFE', `${dir} ${reason}. Remove it or fix its owner and mode (0700).`, {
    details: { dir },
  })
}

/**
 * A directory in the shared temp directory may have been planted by another user to read or redirect
 * what we put there. It must be a real directory (not a symlink), ours, without group/other access.
 * Ownership and mode are not checked on Windows.
 */
export async function checkPrivateDir(dir: string, deps: PrivateDirDeps = {}) {
  const stats = await lstat(dir)
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw unsafe(dir, 'is not a directory')
  }
  const uid = ownUid(deps)
  if (uid === null) {
    return
  }
  if (stats.uid !== uid) {
    throw unsafe(dir, `is owned by uid ${stats.uid}`)
  }
  if ((stats.mode & 0o077) !== 0) {
    throw unsafe(dir, `has mode ${(stats.mode & 0o777).toString(8)}`)
  }
}

/** Creates `dir` (mode 0700) if missing, then `checkPrivateDir`. */
export async function ensurePrivateDir(dir: string, deps: PrivateDirDeps = {}) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await checkPrivateDir(dir, deps)
}

/** Give a new managed leaf directory private permissions, preserving existing paths. */
export async function mkdirPrivateLeaf(dir: string) {
  await mkdir(dirname(dir), { recursive: true })
  try {
    await mkdir(dir, { mode: 0o700 })
  }
  catch (error) {
    if (errorCode(error) !== 'EEXIST') {
      throw error
    }
  }
}

/** Whether a file inside a private directory is a regular file of this user. */
export async function isOwnRegularFile(file: string, deps: PrivateDirDeps = {}) {
  try {
    const stats = await lstat(file)
    const uid = ownUid(deps)
    return stats.isFile() && (uid === null || stats.uid === uid)
  }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return false
    }
    throw error
  }
}
