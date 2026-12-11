import { statfsSync } from 'node:fs'

/** SQLSTATE `disk_full`. */
export const DISK_FULL_SQLSTATE = '53100'

/** Below this much free space, an engine exit is most likely a write that failed for lack of space. */
export const LOW_DISK_BYTES = 64 * 1024 ** 2

/** Why an engine on `dataDir` may have stopped, if its disk is (nearly) full; null otherwise or if unknown. */
export function lowDiskSpace(dataDir: string, minBytes = LOW_DISK_BYTES, statfs: (path: string) => { bavail: number, bsize: number } = statfsSync): string | null {
  let free: number
  try {
    const stats = statfs(dataDir)
    free = stats.bavail * stats.bsize
  }
  catch {
    return null
  }
  return free < minBytes
    ? `the disk holding ${dataDir} is full (${Math.floor(free / 1024 ** 2)} MB free)`
    : null
}
