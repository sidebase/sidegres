import { chmod, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { join } from 'pathe'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { SidegresError } from '../../../src/errors.ts'
import { beginSwap, checkPgMajor, LEGACY_LOCK_FILE, readPgMajor, recoverSwap, removeLegacyLock, swapPaths } from '../../../src/home/index.ts'
import { openOffline } from '../../../src/offline.ts'
import { deadPid, tempDirs } from './helpers.ts'

const dirs = tempDirs('dataDir')

afterAll(dirs.cleanup)

function logger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }
}

describe('home: Postgres major check', () => {
  it('treats a missing PG_VERSION as a new directory', async () => {
    const dataDir = await dirs.create('new')
    expect(await readPgMajor(dataDir)).toBeNull()
    expect(await checkPgMajor(dataDir, '18')).toBeNull()
    expect(await checkPgMajor(join(dataDir, 'missing'), '18')).toBeNull()
  })

  it('accepts the same major', async () => {
    const dataDir = await dirs.create('same')
    await writeFile(join(dataDir, 'PG_VERSION'), '18\n')
    expect(await checkPgMajor(dataDir, '18')).toBe('18')
  })

  it('throws PG_MAJOR_MISMATCH naming sidegres upgrade', async () => {
    const dataDir = await dirs.create('other')
    await writeFile(join(dataDir, 'PG_VERSION'), '17\n')
    const error = await checkPgMajor(dataDir, '18').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SidegresError)
    expect(error).toMatchObject({
      code: 'PG_MAJOR_MISMATCH',
      details: { found: '17', expected: '18' },
    })
    expect(String(error instanceof Error && error.message)).toContain('sidegres upgrade')
  })
})

describe('home: swap recovery', () => {
  it('restores the marked previous directory and discards the staged one', async () => {
    const home = await dirs.create('swap')
    const dataDir = join(home, 'data')
    const paths = await beginSwap(dataDir)
    await mkdir(paths.previous)
    await writeFile(join(paths.previous, 'PG_VERSION'), '18')
    await mkdir(join(paths.previous, 'global'))
    await writeFile(join(paths.previous, 'global', 'pg_control'), 'control')
    await mkdir(paths.next)
    const log = logger()
    expect(await recoverSwap(dataDir, log)).toEqual({ restoredPrevious: true, removedNext: true })
    expect(await readFile(join(dataDir, 'PG_VERSION'), 'utf8')).toBe('18')
    expect((await readdir(home)).sort()).toEqual(['data'])
    expect(log.warn).toHaveBeenCalledOnce()
  })

  it.each([null, 'damaged', '18'])('preserves swap data when the incomplete live directory has PG_VERSION %s', async (version) => {
    const home = await dirs.create('invalid-live')
    const dataDir = join(home, 'data')
    const paths = await beginSwap(dataDir)
    await mkdir(dataDir)
    if (version !== null) {
      await writeFile(join(dataDir, 'PG_VERSION'), version)
    }
    await mkdir(paths.previous)
    await writeFile(join(paths.previous, 'PG_VERSION'), '18')
    await mkdir(paths.next)
    await writeFile(join(paths.next, 'PG_VERSION'), '18')

    await expect(recoverSwap(dataDir)).rejects.toMatchObject({ code: 'IMPORT_FAILED' })
    expect(await readPgMajor(dataDir)).toBe(version)
    expect(await readPgMajor(paths.previous)).toBe('18')
    expect(await readPgMajor(paths.next)).toBe('18')
    expect((await readdir(paths.work)).sort()).toEqual(['next', 'previous', 'sidegres-swap.json'])
  })

  it('preserves legacy siblings and a workspace with an invalid marker', async () => {
    const home = await dirs.create('swap-done')
    const dataDir = join(home, 'data')
    await mkdir(dataDir)
    await mkdir(`${dataDir}.previous`)
    await mkdir(`${dataDir}.next`)
    const paths = swapPaths(dataDir)
    await mkdir(paths.previous, { recursive: true })
    await writeFile(paths.marker, JSON.stringify({ version: 1, dataDir: `${dataDir}.other` }))
    expect(await recoverSwap(dataDir)).toEqual({ restoredPrevious: false, removedNext: false })
    expect((await readdir(home)).sort()).toEqual([
      'data',
      'data.next',
      'data.previous',
      'data.swap-work',
    ])
    expect((await readdir(paths.work)).sort()).toEqual(['previous', 'sidegres-swap.json'])
  })

  it('does not adopt a legacy symlink or a symlink in a marked workspace', async () => {
    const home = await dirs.create('unowned-link')
    const dataDir = join(home, 'data')
    const other = join(home, 'other')
    await mkdir(other)
    await writeFile(join(other, 'PG_VERSION'), '18')
    await symlink(other, `${dataDir}.previous`, 'junction')
    await expect(recoverSwap(dataDir)).rejects.toThrow('restore it manually')
    const paths = await beginSwap(dataDir)
    await symlink(other, paths.previous, 'junction')
    await expect(recoverSwap(dataDir)).rejects.toThrow('not a real directory')
    expect(await readPgMajor(dataDir)).toBeNull()
    expect(await readPgMajor(other)).toBe('18')
  })

  it('removes a stale staged build when the next swap begins; keeps a workspace with a previous directory', async () => {
    const home = await dirs.create('swap-stale')
    const dataDir = join(home, 'data')
    const stale = await beginSwap(dataDir)
    await mkdir(stale.next)
    await writeFile(join(stale.next, 'PG_VERSION'), '18')
    const paths = await beginSwap(dataDir)
    expect(await readdir(paths.work)).toEqual(['sidegres-swap.json'])

    await mkdir(paths.previous)
    await expect(beginSwap(dataDir)).rejects.toThrow('already exists')
    expect((await readdir(paths.work)).sort()).toEqual(['previous', 'sidegres-swap.json'])
  })

  it('does nothing without leftovers', async () => {
    const home = await dirs.create('swap-none')
    expect(await recoverSwap(join(home, 'data'))).toEqual({ restoredPrevious: false, removedNext: false })
  })
})

describe.skipIf(process.platform === 'win32')('managed directory permissions', () => {
  it('creates private leaves and metadata within caller-owned paths', async () => {
    const root = await dirs.create('private-data')
    await chmod(root, 0o755)
    const dir = join(root, 'home')
    const dataDir = join(root, 'data')
    async function mode(path: string) {
      return (await stat(path)).mode & 0o777
    }

    const session = await openOffline({ dir, dataDir })
    try {
      expect(await mode(root)).toBe(0o755)
      expect(await mode(dir)).toBe(0o700)
      expect(await mode(dataDir)).toBe(0o700)
      expect(await mode(join(dir, 'server.json'))).toBe(0o600)
      expect(await mode(`${dataDir}.sidegres.lock`)).toBe(0o600)
    }
    finally {
      await session.close()
    }

    await chmod(dir, 0o755)
    await chmod(dataDir, 0o755)
    const reopened = await openOffline({ dir, dataDir })
    try {
      expect(await mode(dir)).toBe(0o755)
      expect(await mode(dataDir)).toBe(0o755)
    }
    finally {
      await reopened.close()
    }
  })
})

describe('home: legacy lock file', () => {
  it('removes it if its pid is dead and logs one line', async () => {
    const dataDir = await dirs.create('legacy-dead')
    await writeFile(join(dataDir, LEGACY_LOCK_FILE), String(await deadPid()))
    const log = logger()
    expect(await removeLegacyLock(dataDir, { logger: log })).toBe(true)
    expect(await readdir(dataDir)).toEqual([])
    expect(log.info).toHaveBeenCalledOnce()
    expect(log.info.mock.calls[0]?.[0]).toContain('deprecated')
  })

  it('throws HOME_IN_USE if its pid is alive', async () => {
    const dataDir = await dirs.create('legacy-live')
    await writeFile(join(dataDir, LEGACY_LOCK_FILE), '4242')
    const error = await removeLegacyLock(dataDir, {
      isAlive: () => true,
    }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      code: 'HOME_IN_USE',
      details: { pid: 4242 },
    })
  })

  it('removes a file holding its own pid or garbage', async () => {
    const dataDir = await dirs.create('legacy-own')
    await writeFile(join(dataDir, LEGACY_LOCK_FILE), String(process.pid))
    expect(await removeLegacyLock(dataDir)).toBe(true)
    await writeFile(join(dataDir, LEGACY_LOCK_FILE), 'x')
    expect(await removeLegacyLock(dataDir)).toBe(true)
  })

  it('returns false without a lock file', async () => {
    const dataDir = await dirs.create('legacy-none')
    expect(await removeLegacyLock(dataDir)).toBe(false)
    await rm(dataDir, { recursive: true })
    expect(await removeLegacyLock(dataDir)).toBe(false)
  })
})
