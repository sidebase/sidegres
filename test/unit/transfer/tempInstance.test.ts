import { join } from 'pathe'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { withTempInstance } from '../../../src/transfer/tempInstance.ts'
import { tempDirs } from '../../integration/home/helpers.ts'

vi.mock(import('../../../src/database/diskSpace.ts'), async importOriginal => ({
  ...await importOriginal(),
  lowDiskSpace: (dataDir: string) => `the disk holding ${dataDir} is full (3 MB free)`,
}))

vi.mock('../../../src/database/createPGlite.ts', async importOriginal => ({
  ...await importOriginal<object>(),
  createPGlite: async () => ({
    pglite: {
      closed: false,
      close: async () => {
        throw new Error('PGlite failed to initialize properly')
      },
    },
    sessionResetSql: '',
    synchronousCommit: true,
  }),
}))

const dirs = tempDirs('temp-instance')
afterAll(() => dirs.cleanup())

describe('withTempInstance', () => {
  it('names a full disk when a disk engine cannot close', async () => {
    const dataDir = join(await dirs.create('full'), 'db')
    await expect(withTempInstance({ dataDir }, async () => {})).rejects.toThrow(`PGlite could not close: PGlite failed to initialize properly; the disk holding ${dataDir} is full (3 MB free).`)
  })
})
