import type { EngineExitKind } from '../../../src/database/index.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SidegresError } from '../../../src/errors.ts'
import { startTestServer } from '../../helpers/server.ts'

const hooks = vi.hoisted(() => {
  const value: {
    onEngineExit?: ((error: SidegresError, kind: EngineExitKind) => void) | undefined
    /** Runs while startup reads the server parameters. */
    duringStartup?: (() => void) | undefined
  } = {}
  return value
})

vi.mock('../../../src/storage.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/storage.ts')>()
  return {
    ...original,
    openStorage: async (options: Parameters<typeof original.openStorage>[0]) => {
      hooks.onEngineExit = options.onEngineExit
      return original.openStorage(options)
    },
  }
})

vi.mock('../../../src/server/serverParams.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/server/serverParams.ts')>()
  return {
    ...original,
    readServerParams: async (...args: Parameters<typeof original.readServerParams>) => {
      hooks.duringStartup?.()
      return original.readServerParams(...args)
    },
  }
})

const dirs: string[] = []
afterEach(async () => {
  hooks.duringStartup = undefined
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('server: the PGlite engine exits during startup', () => {
  it('fails the startup through its own cleanup, without the fatal callback', { timeout: 30_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sidegres-exit-startup-'))
    dirs.push(dir)
    const onFatal = vi.fn()
    hooks.duringStartup = () => hooks.onEngineExit?.(new SidegresError('PGLITE_EXITED', 'PGlite stopped; the database cannot run queries any more'), 'exit')
    await expect(startTestServer({
      dir,
      dataDir: join(dir, 'data'),
      onFatal,
    })).rejects.toMatchObject({ code: 'PGLITE_EXITED' })
    expect(onFatal).not.toHaveBeenCalled()
    // The home and the data directory were released: the next start takes them.
    hooks.duringStartup = undefined
    const server = await startTestServer({
      dir,
      dataDir: join(dir, 'data'),
    })
    await server.close()
  })
})
