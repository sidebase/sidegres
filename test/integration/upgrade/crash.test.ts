import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { join } from 'pathe'
import { afterAll, describe, expect, it } from 'vitest'
import { PG_MAJOR } from '../../../src/database/index.ts'
import { openOffline } from '../../../src/offline.ts'
import { backupPath } from '../../../src/upgrade/index.ts'
import { startTestServer } from '../../helpers/server.ts'
import { tempDirs } from '../home/helpers.ts'

const CHILD = fileURLToPath(new URL('../../helpers/upgradeChild.ts', import.meta.url))
const NOW = new Date('2026-11-28T10:20:30.456Z')
const dirs = tempDirs('upgrade-crash')
const run = promisify(execFile)

afterAll(() => dirs.cleanup())

async function interruptedUpgrade(killAt: string) {
  const root = await dirs.create(killAt)
  const dataDir = join(root, 'data')
  const home = join(root, 'upgrade-home')
  const restartHome = join(root, 'restart-home')
  const backupDir = backupPath(dataDir, '17', NOW)
  await mkdir(dataDir)
  await writeFile(join(dataDir, 'PG_VERSION'), '17\n')
  await writeFile(join(dataDir, 'original'), 'original contents')
  await expect(run(process.execPath, [
    CHILD,
    home,
    dataDir,
    killAt,
    NOW.toISOString(),
  ], { timeout: 20_000 })).rejects.toMatchObject({
    signal: 'SIGKILL',
    killed: false,
    stdout: `${killAt}\n`,
  })
  return {
    root,
    dataDir,
    restartHome,
    backupDir,
  }
}

describe('interrupted upgrades', () => {
  it.each(['restoring', 'staged', 'renamed-old'])('recovers the original on startup after a hard kill at %s', async (step) => {
    const { root, dataDir, restartHome, backupDir } = await interruptedUpgrade(step)
    const original = step === 'renamed-old'
      ? backupDir
      : dataDir
    expect(await readFile(join(original, 'original'), 'utf8')).toBe('original contents')

    const restart = startTestServer({ dataDir, dir: restartHome }).then(server => server.close())
    await expect(restart).rejects.toMatchObject({
      code: 'PG_MAJOR_MISMATCH',
      details: { found: '17', expected: PG_MAJOR },
    })
    expect(await readFile(join(dataDir, 'original'), 'utf8')).toBe('original contents')
    expect((await readdir(root)).sort()).toEqual(['data', 'restart-home', 'upgrade-home'])
  })

  it('opens the upgraded database offline and preserves the backup after the final rename', async () => {
    const { root, dataDir, restartHome, backupDir } = await interruptedUpgrade('renamed-new')
    const session = await openOffline({ dataDir, dir: restartHome, requireData: true })
    try {
      const { rows } = await session.transfer.run('check', {}, () => session.database.withInstance(
        pglite => pglite.query<{ value: string }>('SELECT value FROM marker'),
      ))
      expect(rows).toEqual([
        { value: 'upgraded' },
      ])
      expect(await readFile(join(backupDir, 'PG_VERSION'), 'utf8')).toBe('17\n')
      expect(await readFile(join(backupDir, 'original'), 'utf8')).toBe('original contents')
    }
    finally {
      await session.close()
    }
    expect((await readdir(root)).sort()).toEqual([
      'data',
      'data-pg17-backup-2026-11-28T10-20-30-456Z',
      'restart-home',
      'upgrade-home',
    ])
  })
})
