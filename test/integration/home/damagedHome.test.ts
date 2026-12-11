import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { join } from 'pathe'
import { afterAll, describe, expect, it } from 'vitest'
import { findDamagedSnapshots, inspectSnapshot, listSnapshots } from '../../../src/home/index.ts'
import { openOffline } from '../../../src/offline.ts'
import { tempDirs } from './helpers.ts'

const dirs = tempDirs('damaged-home')
afterAll(dirs.cleanup)

describe('damaged home', () => {
  it('a data directory without pg_control fails with DATA_DIR_DAMAGED naming it', { timeout: 60_000 }, async () => {
    const dir = await dirs.create('no-control')
    const dataDir = join(dir, 'data')
    const session = await openOffline({ dir, dataDir })
    await session.close()
    await rm(join(dataDir, 'global', 'pg_control'))
    await expect(openOffline({ dir, dataDir })).rejects.toMatchObject({
      code: 'DATA_DIR_DAMAGED',
      // PGlite cannot close after the abort either: embedders are told to restart.
      message: expect.stringMatching(new RegExp(`^The data directory ${dataDir} is damaged or unreadable \\(global/pg_control is missing\\).*Restart the process before opening the database again\\.$`)),
      details: { dataDir, pgControlMissing: true },
    })
  })

  it('names damaged snapshot metadata in list warnings and in restore lookups', async () => {
    const dir = await dirs.create('snapshots')
    const snapshots = join(dir, 'snapshots')
    await mkdir(snapshots)
    await writeFile(join(snapshots, 'snap1.json'), '{"name":"snap1","creat')
    await writeFile(join(snapshots, 'other.json'), JSON.stringify({ name: 'not-other' }))
    expect(await findDamagedSnapshots(dir)).toEqual([
      join(snapshots, 'other.json'),
      join(snapshots, 'snap1.json'),
    ])
    await expect(inspectSnapshot(dir, 'snap1')).rejects.toMatchObject({
      code: 'SNAPSHOT_NOT_FOUND',
      message: `Snapshot snap1 cannot be read: ${join(snapshots, 'snap1.json')} is damaged or not snapshot metadata. Remove it, or save the snapshot again.`,
    })
    await expect(inspectSnapshot(dir, 'absent')).rejects.toMatchObject({ code: 'SNAPSHOT_NOT_FOUND', message: 'No snapshot named absent' })
  })

  it.skipIf(process.getuid?.() === 0)('lists the other snapshots and warns about metadata it cannot read', { timeout: 60_000 }, async () => {
    const dir = await dirs.create('unreadable')
    const session = await openOffline({
      dir,
      dataDir: join(dir, 'data'),
    })
    try {
      await session.transfer.snapshotSave('good')
      await session.transfer.snapshotSave('locked')
    }
    finally {
      await session.close()
    }
    const locked = join(dir, 'snapshots', 'locked.json')
    await chmod(locked, 0o000)
    try {
      expect((await listSnapshots(dir)).map(snapshot => snapshot.name)).toEqual(['good'])
      expect(await findDamagedSnapshots(dir)).toEqual([locked])
    }
    finally {
      await chmod(locked, 0o600)
    }
  })
})
