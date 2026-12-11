import type { TransferIo } from '../../../src/cli/transfer.ts'
import { randomUUID } from 'node:crypto'
import { lstat, writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { resetCommandRun } from '../../../src/cli/commands/reset.ts'
import { snapshotRestoreRun } from '../../../src/cli/commands/snapshot.ts'
import { runCommand } from '../../../src/cli/exitCodes.ts'
import { createControlServer } from '../../../src/control/index.ts'
import { SidegresError } from '../../../src/errors.ts'
import { acquireHome, canonicalPath, controlSocketPath, ensureSnapshotDir, snapshotFiles, writeSnapshotMeta } from '../../../src/home/index.ts'
import { startTestServer } from '../../helpers/server.ts'
import { WireClient } from '../../helpers/wire.ts'
import { serverInfo, tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('snapshot-confirmation')
const CREATED_AT = '2026-02-01T00:00:00.000Z'
afterAll(dirs.cleanup)

function transferIo(cwd: string, ask: TransferIo['ask']) {
  return {
    stdout: {
      write: vi.fn(),
    },
    stderr: {
      write: vi.fn(),
    },
    interactive: true,
    ask,
    cwd,
    setExitCode: vi.fn(),
    onInterrupt: () => () => {},
    exit: vi.fn(),
  } satisfies TransferIo
}

describe('snapshot confirmation', () => {
  it('overwrites on save only the generation the overwrite was confirmed for', async () => {
    const cwd = await dirs.create('save-generation')
    const server = await startTestServer({
      dir: join(cwd, '.sidegres'),
      dataDir: join(cwd, 'data'),
    })
    try {
      const generationOf = async () => (await server.transfer.snapshotSelections()).find(entry => entry.snapshot.name === 'saved')?.generation
      await server.transfer.snapshotSave('saved')
      const confirmed = await generationOf()
      await server.transfer.snapshotSave('saved', { force: true })
      const newer = await generationOf()
      const error = await server.transfer.snapshotSave('saved', { force: true, expectedGeneration: confirmed }).catch((thrown: unknown) => thrown)
      expect(error).toBeInstanceOf(SidegresError)
      expect(error).toMatchObject({ code: 'SNAPSHOT_CHANGED' })
      expect(await generationOf()).toBe(newer)
      await server.transfer.snapshotSave('saved', { force: true, expectedGeneration: newer })
      expect(await generationOf()).not.toBe(newer)
    }
    finally {
      await server.close()
    }
  })

  it('binds snapshot restore and reset to the generation displayed before the prompt', async () => {
    const cwd = await dirs.create('online')
    const server = await startTestServer({
      dir: join(cwd, '.sidegres'),
      dataDir: join(cwd, 'data'),
    })
    const client = await WireClient.connect(server.port)
    try {
      await client.query('CREATE TABLE item (id integer); INSERT INTO item VALUES (1)')
      for (const { command, args } of [
        {
          command: snapshotRestoreRun,
          args: { name: 'saved' },
        },
        {
          command: resetCommandRun,
          args: { to: 'saved' },
        },
      ]) {
        await server.transfer.snapshotSave('saved', { force: true })
        const { snapshot } = await server.transfer.snapshotInspect('saved')
        const ask = vi.fn(async () => {
          await client.query('UPDATE item SET id = 2')
          await server.transfer.snapshotSave('saved', { force: true })
          await client.query('UPDATE item SET id = 3')
          return 'yes'
        })
        const io = transferIo(cwd, ask)
        await runCommand(() => command(args, io), io)
        expect(ask).toHaveBeenCalledWith(expect.stringContaining(`snapshot saved (${snapshot.createdAt})`))
        expect(io.exit).toHaveBeenCalledWith(8)
        expect(io.stderr.write).toHaveBeenCalledWith(expect.stringContaining('error SNAPSHOT_CHANGED'))
        expect((await client.query('SELECT id FROM item')).rows).toEqual([
          ['3'],
        ])
      }
    }
    finally {
      client.close()
      await server.close()
    }
  })

  it('can decline an offline snapshot reset before opening PGlite', async () => {
    const cwd = await dirs.create('offline')
    const homeDir = join(cwd, '.sidegres')
    const name = 'saved'
    await ensureSnapshotDir(homeDir)
    await writeFile(snapshotFiles(homeDir, name).archive, '')
    await writeSnapshotMeta(homeDir, {
      name,
      createdAt: CREATED_AT,
      pgMajor: '18',
      toolVersion: '0.1.0',
      sizeBytes: 0,
      schemaFingerprint: `sha256:${'0'.repeat(64)}`,
      tableCount: 0,
      rowCount: 0,
      origin: 'manual',
    })
    const dataDir = join(homeDir, 'data')
    const ask = vi.fn(async () => {
      await expect(lstat(dataDir)).rejects.toMatchObject({ code: 'ENOENT' })
      return 'no'
    })
    const io = transferIo(cwd, ask)
    await resetCommandRun({ to: name }, io)
    expect(io.setExitCode).toHaveBeenCalledWith(1)
    expect(ask).toHaveBeenCalledWith(expect.stringContaining(`snapshot saved (${CREATED_AT})`))
    await expect(lstat(dataDir)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('requires an updated server for interactive confirmation and preserves --yes compatibility', async () => {
    const cwd = await dirs.create('old-server')
    const homeDir = await canonicalPath(join(cwd, '.sidegres'))
    const dataDir = join(homeDir, 'data')
    const instanceId = randomUUID()
    const path = controlSocketPath(homeDir)
    const home = await acquireHome(homeDir, serverInfo({
      homeDir,
      dataDir,
      instanceId,
      controlSocket: path,
    }))
    const restore = vi.fn(async () => ({
      operation: 'snapshot.restore',
      file: null,
      sizeBytes: null,
      format: 'tgz',
      tableCount: 1,
      rowCount: 1,
      durationMs: 1,
    }))
    try {
      const server = await createControlServer({
        path,
        instanceId,
        handlers: {
          'snapshot.inspect': async () => {
            throw new SidegresError('CONTROL_INVALID', 'unknown method "snapshot.inspect"')
          },
          'snapshot.restore': restore,
        },
      })
      try {
        const ask = vi.fn(async () => 'yes')
        const io = transferIo(cwd, ask)
        await expect(snapshotRestoreRun({ name: 'saved' }, io)).rejects.toMatchObject({
          code: 'CONTROL_VERSION',
          message: expect.stringContaining('Restart the running server'),
        })
        expect(ask).not.toHaveBeenCalled()
        expect(restore).not.toHaveBeenCalled()
        await snapshotRestoreRun({ name: 'saved', yes: true }, io)
        expect(restore).toHaveBeenCalledWith({ name: 'saved' }, expect.anything())
        expect(ask).not.toHaveBeenCalled()
      }
      finally {
        await server.close()
      }
    }
    finally {
      await home.release()
    }
  })
})
