import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { afterAll, describe, expect, it } from 'vitest'
import { EngineDisposalError } from '../../../src/errors.ts'
import { buildStagedDatabase } from '../../../src/transfer/tempInstance.ts'
import { tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('disk-full')
afterAll(() => dirs.cleanup())

describe('staged build on a full disk', () => {
  it('fails with DISK_FULL and removes the staged files, also when the staged engine could not close', async () => {
    const home = await dirs.create('full')
    const dataDir = join(home, 'data')
    await mkdir(dataDir)
    const error = await buildStagedDatabase(dataDir, async (next) => {
      await mkdir(next)
      await writeFile(join(next, 'PG_VERSION'), '18')
      throw new EngineDisposalError({ name: 'ErrnoError', errno: 51 }, new Error('could not write'))
    }).then(() => null, (caught: unknown) => caught)
    expect(error).toMatchObject({
      code: 'DISK_FULL',
      message: expect.stringContaining('while building the new database in'),
    })
    expect(await readdir(home)).toEqual(['data'])
    // The next build starts without "already exists".
    await expect(buildStagedDatabase(dataDir, async next => next)).resolves.toBe(join(`${dataDir}.swap-work`, 'next'))
  })
})
