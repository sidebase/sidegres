import type { FileHandle } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { link, open, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'pathe'
import { SidegresError } from '../errors.ts'
import { errorCode } from '../home/index.ts'

function fileExists(file: string) {
  return new SidegresError('FILE_EXISTS', `${file} exists; pass --force to overwrite it`, {
    details: { file },
  })
}

export async function assertWritable(file: string, force: boolean) {
  if (force) {
    return
  }
  try {
    await stat(file)
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return
    }
    throw error
  }
  throw fileExists(file)
}

export async function assertReadable(file: string) {
  try {
    const info = await stat(file)
    if (info.isFile()) {
      return info
    }
  }
  catch (error) {
    const code = errorCode(error)
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw error
    }
  }
  throw new SidegresError('FILE_NOT_FOUND', `${file} does not exist or is not a file`, {
    details: { file },
  })
}

/**
 * `write` fills a temp file next to `file`; on success it is moved into place (without `force` only if `file` still does
 * not exist), on failure it is removed. Returns the final size.
 */
export async function writeAtomically(file: string, force: boolean, write: (handle: FileHandle) => Promise<void>) {
  await assertWritable(file, force)
  const tempFile = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`)
  const handle = await open(tempFile, 'wx', 0o600)
  try {
    try {
      await write(handle)
    }
    finally {
      await handle.close()
    }
    if (force) {
      await rename(tempFile, file)
    }
    else {
      try {
        await link(tempFile, file)
      }
      catch (error) {
        if (errorCode(error) === 'EEXIST') {
          throw fileExists(file)
        }
        throw error
      }
    }
    return (await stat(file)).size
  }
  finally {
    await rm(tempFile, { force: true })
  }
}

/** Wraps a non-`SidegresError` failure of an export as `EXPORT_FAILED`. */
export function exportFailed(file: string, error: unknown) {
  if (error instanceof SidegresError) {
    return error
  }
  const reason = error instanceof Error
    ? error.message
    : String(error)
  return new SidegresError('EXPORT_FAILED', `Export to ${file} failed: ${reason}`, {
    cause: error,
    details: { file },
  })
}

function pad(value: number) {
  return String(value).padStart(2, '0')
}

/** `YYYYMMDD-HHMMSS` in local time. */
export function localTimestamp(now: number) {
  const date = new Date(now)
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** `HH:MM:SS` in local time. */
export function localClockTime(now: number) {
  const date = new Date(now)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** `delta-YYYYMMDD-HHMMSS.sql`, the default file of `capture stop`. */
export function defaultDeltaFile(now: number) {
  return `delta-${localTimestamp(now)}.sql`
}
