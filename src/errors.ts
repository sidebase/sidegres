import { inspect } from 'node:util'
import { z } from 'zod'

export class SidegresError extends Error {
  code: string
  details?: unknown

  constructor(code: string, message: string, options?: { details?: unknown, cause?: unknown }) {
    super(message, options?.cause === undefined
      ? undefined
      : { cause: options.cause })
    this.name = 'SidegresError'
    this.code = code
    if (options?.details !== undefined)
      this.details = options.details
  }
}

const foreignErrorSchema = z.object({
  name: z.literal('SidegresError'),
  code: z.string().min(1),
  message: z.string(),
  details: z.unknown().optional(),
})

/**
 * A `SidegresError` from another copy of the package (e.g. a seed definition imported from a second install) fails
 * `instanceof`; this turns it into a local one with the same code, message and details. Other values pass through.
 */
export function adoptForeignError(error: unknown): unknown {
  if (!(error instanceof Error) || error instanceof SidegresError)
    return error
  const parsed = foreignErrorSchema.safeParse(error)
  if (!parsed.success)
    return error
  return new SidegresError(parsed.data.code, parsed.data.message, {
    cause: error,
    ...(parsed.data.details === undefined
      ? {}
      : { details: parsed.data.details }),
  })
}

/** Runs `fn` (code from a seed definition) and rethrows its errors through `adoptForeignError`. */
export async function adoptingErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  }
  catch (error) {
    throw adoptForeignError(error)
  }
}

/** Emscripten file-system errno values (PGlite's `FS.ErrnoError`, a plain object), as system error codes. */
const EMSCRIPTEN_ERRNO: Readonly<Record<number, string>> = {
  2: 'EACCES',
  20: 'EEXIST',
  22: 'EFBIG',
  29: 'EIO',
  44: 'ENOENT',
  51: 'ENOSPC',
  69: 'EROFS',
}
const ERRNO_TEXT: Readonly<Record<string, string>> = {
  EACCES: 'permission denied',
  EDQUOT: 'disk quota exceeded',
  EEXIST: 'file exists',
  EFBIG: 'file too large',
  EIO: 'input/output error',
  ENOENT: 'no such file or directory',
  ENOSPC: 'no space left on device',
  EROFS: 'read-only file system',
}
const DISK_FULL_CODES = new Set(['ENOSPC', 'EDQUOT'])
/** Details of an error after which data was already changed (a committed refresh, a restore, a failed rollback). */
const changedDetailsSchema = z.union([
  z.object({
    applied: z.literal(true),
  }),
  z.object({
    restored: z.literal(true),
  }),
  z.object({
    rollbackFailed: z.literal(true),
  }),
])
/** Node's and `describeError`'s wording of ENOSPC, e.g. `ENOSPC: no space left on device, write '/x'` or `… (errno 51)`. */
const NO_SPACE_TEXT = /(?:ENOSPC: )?no space left on device(?:, \w+(?: '[^']*')?)?(?: \(errno \d+\))?/gi
export const DISK_FULL_ERROR_CODE = 'DISK_FULL'

const errnoErrorSchema = z.object({
  name: z.literal('ErrnoError'),
  errno: z.number(),
})
const systemErrorSchema = z.object({
  code: z.string(),
  path: z.string().optional(),
})
const causeSchema = z.object({
  cause: z.unknown(),
})
const aggregateSchema = z.object({
  errors: z.array(z.unknown()),
})

/** The system error code of a Node error (`code`) or of an Emscripten `ErrnoError` (`errno`). */
export function systemErrorCode(error: unknown): string | undefined {
  const errno = errnoErrorSchema.safeParse(error)
  if (errno.success) {
    return EMSCRIPTEN_ERRNO[errno.data.errno]
  }
  const system = systemErrorSchema.safeParse(error)
  return system.success && /^E[A-Z]+$/.test(system.data.code)
    ? system.data.code
    : undefined
}

/** A readable message for any thrown value; never `[object Object]`. */
export function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name
  }
  const errno = errnoErrorSchema.safeParse(error)
  if (errno.success) {
    const code = EMSCRIPTEN_ERRNO[errno.data.errno]
    return code === undefined
      ? `file system error (errno ${errno.data.errno})`
      : `${code}: ${ERRNO_TEXT[code] ?? 'file system error'} (errno ${errno.data.errno})`
  }
  return typeof error === 'string'
    ? error
    : inspect(error, { depth: 2, breakLength: Infinity })
}

/** The details of a coded error, plus `path`: a mapped error keeps what the original reported. */
function keptDetails(error: unknown, path: string | undefined) {
  const original = error instanceof SidegresError && typeof error.details === 'object' && error.details !== null
    ? error.details
    : {}
  const details = path === undefined
    ? original
    : { ...original, path }
  return {
    original,
    details: Object.keys(details).length === 0
      ? undefined
      : details,
  }
}

/** The first value in `error`, its causes and aggregated errors that matches. */
export function findInChain(error: unknown, matches: (value: object) => boolean, depth = 0): object | null {
  if (depth > 8 || error === null || typeof error !== 'object') {
    return null
  }
  if (matches(error)) {
    return error
  }
  const aggregate = aggregateSchema.safeParse(error)
  for (const inner of aggregate.success
    ? aggregate.data.errors
    : []) {
    const found = findInChain(inner, matches, depth + 1)
    if (found !== null) {
      return found
    }
  }
  const cause = causeSchema.safeParse(error)
  return cause.success
    ? findInChain(cause.data.cause, matches, depth + 1)
    : null
}

/** The first system error with one of `codes` in the chain, with its path when it has one. */
function findSystemError(error: unknown, codes: ReadonlySet<string>): { path?: string } | null {
  const found = findInChain(error, value => codes.has(systemErrorCode(value) ?? ''))
  if (found === null) {
    return null
  }
  const system = systemErrorSchema.safeParse(found)
  return system.success && system.data.path !== undefined
    ? { path: system.data.path }
    : {}
}

function findDiskFull(error: unknown) {
  return findSystemError(error, DISK_FULL_CODES)
}

const PERMISSION_CODES = new Set(['EACCES', 'EPERM'])
export const PERMISSION_DENIED_ERROR_CODE = 'PERMISSION_DENIED'
export const DATA_DIR_DAMAGED_ERROR_CODE = 'DATA_DIR_DAMAGED'

/**
 * `PERMISSION_DENIED` naming the path, when `error` was caused by EACCES or EPERM; `null` otherwise. `path` names the
 * file when the error itself does not (Emscripten) or names a temporary file.
 */
export function asPermissionDenied(error: unknown, path?: string): SidegresError | null {
  if (error instanceof SidegresError && error.code === PERMISSION_DENIED_ERROR_CODE) {
    return error
  }
  const found = findSystemError(error, PERMISSION_CODES)
  // Part of the operation took effect: its own message says so (and its hint what to do); the cause names the path.
  if (found === null || changedDetailsSchema.safeParse(keptDetails(error, undefined).original).success) {
    return null
  }
  const target = path ?? found.path
  const { details } = keptDetails(error, target)
  return new SidegresError(PERMISSION_DENIED_ERROR_CODE, target === undefined
    ? `Permission denied: ${describeError(error)}. Check the owner and mode of the home and data directory.`
    : `Permission denied: ${target}. Check that this user may read and write it (owner and mode).`, {
    cause: error,
    ...(details === undefined
      ? {}
      : { details }),
  })
}

/** An Emscripten abort (`Aborted(…)`): the engine stopped inside, e.g. on a damaged data directory. */
export function isEngineAbort(error: unknown) {
  return findInChain(error, value => value instanceof Error && value.message.startsWith('Aborted(')) !== null
}

/**
 * `DISK_FULL` naming what failed, when `error` was caused by a full disk (ENOSPC, EDQUOT); `null` otherwise. `during`
 * describes the action ("while building the new database in …"); without it the original message is kept.
 */
export function asDiskFull(error: unknown, during?: string): SidegresError | null {
  if (error instanceof SidegresError && error.code === DISK_FULL_ERROR_CODE) {
    return error
  }
  const found = findDiskFull(error)
  if (found === null) {
    return null
  }
  const where = found.path === undefined
    ? ''
    : ` (${found.path})`
  // Without `during`, keep the original message minus its own "no space left" text.
  const message = describeError(error).replace(NO_SPACE_TEXT, '').replace(/^[\s:,.]+|[\s:,.]+$/g, '')
  const context = during === undefined
    ? message === ''
      ? ''
      : `: ${message}`
    : ` ${during}`
  const { original, details } = keptDetails(error, found.path)
  // A retry could apply a non-idempotent change twice.
  const advice = changedDetailsSchema.safeParse(original).success
    ? 'Free space, then check the state before repeating the operation: part of it already took effect'
    : 'Free space and try again'
  return new SidegresError(DISK_FULL_ERROR_CODE, `No space left on device${where}${context}. ${advice}.`, {
    cause: error,
    ...(details === undefined
      ? {}
      : { details }),
  })
}

export class EngineDisposalError extends SidegresError {
  /** `disk`: why the disk may have caused it (`lowDiskSpace`), or null. */
  constructor(error: unknown, during?: unknown, disk: string | null = null) {
    const reason = describeError(error)
    super('PGLITE_START_FAILED', `PGlite could not close: ${reason}${disk === null
      ? ''
      : `; ${disk}`}. Restart the Sidegres process before opening the database again.`, {
      cause: during === undefined
        ? error
        : new AggregateError([during, error], 'Engine setup and disposal failed'),
    })
  }
}
