import type { TransferIo } from '../../../src/cli/transfer.ts'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { importCommandRun } from '../../../src/cli/commands/import.ts'
import { createControlServer } from '../../../src/control/index.ts'
import { acquireHome, canonicalPath, controlSocketPath } from '../../../src/home/index.ts'
import { startTestServer } from '../../helpers/server.ts'
import { WireClient } from '../../helpers/wire.ts'
import { serverInfo, tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('import-settings')
afterAll(dirs.cleanup)

function transferIo(cwd: string) {
  return {
    stdout: {
      write: vi.fn(),
    },
    stderr: {
      write: vi.fn(),
    },
    interactive: false,
    ask: vi.fn(async () => ''),
    cwd,
    setExitCode: vi.fn(),
    onInterrupt: () => () => {},
    exit: vi.fn(),
  } satisfies TransferIo
}

const result = {
  operation: 'import',
  file: null,
  sizeBytes: null,
  format: 'sql',
  tableCount: 1,
  rowCount: 1,
  durationMs: 1,
}

describe('import --set over control', () => {
  it('refuses settings with a restart hint when the running server only knows plain import', async () => {
    const cwd = await dirs.create('old-server')
    const file = join(cwd, 'data.sql')
    await writeFile(file, 'SELECT 1;\n')
    const homeDir = await canonicalPath(join(cwd, '.sidegres'))
    const instanceId = randomUUID()
    const path = controlSocketPath(homeDir)
    const home = await acquireHome(homeDir, serverInfo({
      homeDir,
      dataDir: join(homeDir, 'data'),
      instanceId,
      controlSocket: path,
    }))
    const plainImport = vi.fn(async () => result)
    try {
      const server = await createControlServer({
        path,
        instanceId,
        handlers: { import: plainImport },
      })
      try {
        const io = transferIo(cwd)
        await expect(importCommandRun({ file: 'data.sql', replace: true }, [
          'data.sql',
          '--replace',
          '--set',
          'demo.value=x',
        ], io)).rejects.toMatchObject({
          code: 'CONTROL_VERSION',
          message: expect.stringContaining('Restart the running server'),
        })
        expect(plainImport).not.toHaveBeenCalled()
        await importCommandRun({ file: 'data.sql', replace: true }, ['data.sql', '--replace'], io)
        expect(plainImport).toHaveBeenCalledWith({ file, mode: 'replace' }, expect.anything())
      }
      finally {
        await server.close()
      }
    }
    finally {
      await home.release()
    }
  })

  it('applies the settings on a current server', async () => {
    const cwd = await dirs.create('current-server')
    const file = join(cwd, 'data.sql')
    await writeFile(file, `CREATE TABLE item (value text); INSERT INTO item VALUES (current_setting('demo.value'));\n`)
    const server = await startTestServer({
      dir: join(cwd, '.sidegres'),
      dataDir: join(cwd, 'data'),
    })
    try {
      await importCommandRun({ file: 'data.sql', replace: true }, [
        'data.sql',
        '--replace',
        '--set',
        'demo.value=applied',
      ], transferIo(cwd))
      const client = await WireClient.connect(server.port)
      try {
        expect((await client.query('SELECT value FROM item')).rows).toEqual([
          ['applied'],
        ])
      }
      finally {
        client.close()
      }
    }
    finally {
      await server.close()
    }
  })
})
