import { describe, expect, it } from 'vitest'
import { formatError } from '../../src/cli/exitCodes.ts'
import { adoptForeignError, adoptingErrors, asDiskFull, asPermissionDenied, describeError, EngineDisposalError, isEngineAbort, SidegresError } from '../../src/errors.ts'

/** Stand-in for `SidegresError` of another package copy: same shape, different class. */
class ForeignSidegresError extends Error {
  code: string
  details?: unknown

  constructor(code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'SidegresError'
    this.code = code
    if (details !== undefined)
      this.details = details
  }
}

describe('adoptForeignError', () => {
  it('turns a foreign SidegresError into a local one', () => {
    const foreign = new ForeignSidegresError('SEED_SOURCE_UNAVAILABLE', 'offline', { repo: 'acme/app-testdata' })
    const adopted = adoptForeignError(foreign)
    expect(adopted).toBeInstanceOf(SidegresError)
    expect(adopted).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      message: 'offline',
      details: { repo: 'acme/app-testdata' },
      cause: foreign,
    })
  })

  it('leaves details unset when the foreign error has none', () => {
    const adopted = adoptForeignError(new ForeignSidegresError('SEED_FAILED', 'x'))
    expect(adopted).toBeInstanceOf(SidegresError)
    expect(adopted).toMatchObject({ details: undefined })
  })

  it('passes local errors, other errors and non-errors through', () => {
    const local = new SidegresError('SEED_FAILED', 'x')
    const plain = new Error('x')
    const wrongName = Object.assign(new Error('x'), { code: 'SEED_FAILED' })
    const noCode = new ForeignSidegresError('', 'x')
    const notAnError = { name: 'SidegresError', code: 'SEED_FAILED', message: 'x' }
    for (const value of [
      local,
      plain,
      wrongName,
      noCode,
      notAnError,
      'text',
    ])
      expect(adoptForeignError(value)).toBe(value)
  })

  it('adoptingErrors rethrows adopted errors and returns results', async () => {
    await expect(adoptingErrors(async () => 1)).resolves.toBe(1)
    const error = await adoptingErrors(async () => {
      throw new ForeignSidegresError('SEED_PARAM_INVALID', 'bad')
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SidegresError)
    expect(error).toMatchObject({ code: 'SEED_PARAM_INVALID' })
  })
})

describe('disk errors', () => {
  const errno = (value: number) => ({ name: 'ErrnoError', errno: value })
  function nodeError(code: string, path: string) {
    return Object.assign(new Error(`${code}: no space left on device, write '${path}'`), { code, path, syscall: 'write' })
  }

  it('describes non-Error throwables instead of [object Object]', () => {
    expect(describeError(errno(51))).toBe('ENOSPC: no space left on device (errno 51)')
    expect(describeError(errno(999))).toBe('file system error (errno 999)')
    expect(describeError({ reason: 'odd' })).toBe(`{ reason: 'odd' }`)
    expect(new EngineDisposalError(errno(51)).message).toContain('PGlite could not close: ENOSPC: no space left on device (errno 51)')
  })

  it('names a full disk in an engine disposal failure', () => {
    expect(new EngineDisposalError(new Error('PGlite failed to initialize properly'), undefined, 'the disk holding /d is full (3 MB free)').message)
      .toBe('PGlite could not close: PGlite failed to initialize properly; the disk holding /d is full (3 MB free). Restart the Sidegres process before opening the database again.')
  })

  it('turns a full disk anywhere in the cause chain into DISK_FULL, with the path when known', () => {
    const disposal = new EngineDisposalError(errno(51), new Error('first failure'))
    expect(asDiskFull(disposal, 'while building the new database in /h/data.swap-work/next')).toMatchObject({
      code: 'DISK_FULL',
      message: 'No space left on device while building the new database in /h/data.swap-work/next. Free space and try again.',
    })
    const wrapped = new SidegresError('IMPORT_FAILED', 'Replacing the database failed', {
      cause: nodeError('ENOSPC', '/h/data/base/1'),
    })
    expect(asDiskFull(wrapped)).toMatchObject({
      code: 'DISK_FULL',
      message: 'No space left on device (/h/data/base/1): Replacing the database failed. Free space and try again.',
      details: { path: '/h/data/base/1' },
    })
    expect(asDiskFull(new AggregateError([
      new Error('x'),
      nodeError('EDQUOT', '/q'),
    ], 'both failed'))).toMatchObject({ code: 'DISK_FULL' })
    expect(asDiskFull(new Error(`Export to /x.sql failed: ENOSPC: no space left on device, write '/x.sql'`, {
      cause: nodeError('ENOSPC', '/x.sql'),
    }))?.message)
      .toBe('No space left on device (/x.sql): Export to /x.sql failed. Free space and try again.')
    expect(asDiskFull(new Error('Import failed: ENOSPC: no space left on device.', {
      cause: nodeError('ENOSPC', '/i'),
    }))?.message)
      .toBe('No space left on device (/i): Import failed. Free space and try again.')
    expect(asDiskFull(new Error('other'))).toBeNull()
    expect(asDiskFull(errno(44))).toBeNull()
  })

  it('keeps the original details and does not advise a retry after data was changed', () => {
    const enospc = nodeError('ENOSPC', '/h/seed/state.json')
    const committed = new SidegresError('SEED_FAILED', 'The refresh was applied, but the seed state could not be saved', {
      cause: enospc,
      details: { phase: 'refresh-state', applied: true },
    })
    expect(asDiskFull(committed)).toMatchObject({
      code: 'DISK_FULL',
      message: 'No space left on device (/h/seed/state.json): The refresh was applied, but the seed state could not be saved. Free space, then check the state before repeating the operation: part of it already took effect.',
      details: { phase: 'refresh-state', applied: true, path: '/h/seed/state.json' },
    })
    const untouched = new SidegresError('EXPORT_FAILED', 'Export to /x failed', {
      cause: enospc,
      details: { file: '/x' },
    })
    expect(asDiskFull(untouched)).toMatchObject({
      message: expect.stringMatching(/Free space and try again\.$/),
      details: { file: '/x', path: '/h/seed/state.json' },
    })
    const denied = Object.assign(new Error('EACCES'), { code: 'EACCES', path: '/p' })
    // Its own message says what took effect: not replaced by a permission message.
    expect(asPermissionDenied(new SidegresError('SEED_FAILED', 'x', {
      cause: denied,
      details: { applied: true },
    }))).toBeNull()
    expect(asPermissionDenied(new SidegresError('EXPORT_FAILED', 'x', {
      cause: denied,
      details: { file: '/x' },
    }))?.details).toEqual({ file: '/x', path: '/p' })
  })

  it('prints an uncoded ENOSPC as DISK_FULL', () => {
    expect(formatError(nodeError('ENOSPC', '/h/server.json')).lines[0]).toBe(`error DISK_FULL: No space left on device (/h/server.json). Free space and try again.`)
    expect(formatError(errno(51)).lines[0]).toBe('error DISK_FULL: No space left on device. Free space and try again.')
  })
})

describe('permission and engine abort errors', () => {
  it('turns EACCES and EPERM into PERMISSION_DENIED naming the path', () => {
    const denied = Object.assign(new Error(`EACCES: permission denied, open '/h/server.json.1-x.tmp'`), { code: 'EACCES', path: '/h/server.json.1-x.tmp' })
    expect(asPermissionDenied(denied)).toMatchObject({
      code: 'PERMISSION_DENIED',
      message: 'Permission denied: /h/server.json.1-x.tmp. Check that this user may read and write it (owner and mode).',
      details: { path: '/h/server.json.1-x.tmp' },
    })
    expect(asPermissionDenied(new SidegresError('EXPORT_FAILED', 'x', { cause: denied }), '/h/server.json')?.message).toContain('Permission denied: /h/server.json.')
    expect(asPermissionDenied({ name: 'ErrnoError', errno: 2 })?.message).toBe('Permission denied: EACCES: permission denied (errno 2). Check the owner and mode of the home and data directory.')
    expect(asPermissionDenied(Object.assign(new Error('EPERM'), { code: 'EPERM' }))).toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(asPermissionDenied(new Error('other'))).toBeNull()
    expect(formatError(denied).lines[0]).toBe('error PERMISSION_DENIED: Permission denied: /h/server.json.1-x.tmp. Check that this user may read and write it (owner and mode).')
  })

  it('finds an Emscripten abort behind a failed close', () => {
    const abort = new Error('Aborted(). Build with -sASSERTIONS for more info.')
    expect(isEngineAbort(new EngineDisposalError(abort, abort))).toBe(true)
    expect(isEngineAbort(new Error('could not open'))).toBe(false)
  })
})
