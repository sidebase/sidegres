import { randomUUID } from 'node:crypto'
import { lstat, mkdir, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'pathe'
import { errorCode } from './process.ts'

const TEMP_HOME_PREFIX = 'sidegres-'

export function tempHomePath(tmpDir: string = tmpdir(), id: string = randomUUID()) {
  return resolve(join(tmpDir, `${TEMP_HOME_PREFIX}${id}`))
}

/** Creates the private home directory of a memory-mode server (mode 0700). */
export async function createTempHome(homeDir: string) {
  await mkdir(homeDir, { recursive: true, mode: 0o700 })
}

/** Removes a memory-mode home. Anything but `<tmpDir>/sidegres-*` is left alone (`false`). */
export async function removeTempHome(homeDir: string, tmpDir = tmpdir()) {
  const path = resolve(homeDir)
  if (dirname(path) !== resolve(tmpDir) || !basename(path).startsWith(TEMP_HOME_PREFIX)) {
    return false
  }
  const removed = `${path}.closed-${randomUUID()}`
  try {
    if (!(await lstat(path)).isDirectory()) {
      return false
    }
    await rename(path, removed)
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return true
    }
    throw error
  }
  await rm(removed, { recursive: true, force: true })
  return true
}
