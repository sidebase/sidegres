import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SidegresError } from '../../../src/errors.ts'
import { silentLogger } from '../../../src/logger.ts'
import { runProcess } from '../../../src/upgrade/child.ts'
import { installOld } from '../../../src/upgrade/install.ts'

const host = vi.hoisted(() => ({ platform: 'win32' }))
vi.mock(import('node:process'), async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    default: new Proxy(actual.default, {
      get(target, key) {
        return key === 'platform'
          ? host.platform
          : Reflect.get(target, key)
      },
    }),
  }
})
vi.mock(import('../../../src/upgrade/child.ts'), () => ({
  runProcess: vi.fn(),
}))

const ROOT = fileURLToPath(new URL('../../.tmp/upgrade-install', import.meta.url))
const resolver = /(?:^|[\\/])where\.exe$/
const child = vi.mocked(runProcess)
const packages = ['@electric-sql/pglite@0.4.6']
let tempDir: string

beforeEach(async () => {
  host.platform = 'win32'
  child.mockReset().mockResolvedValue({ stdout: '', stderr: '' })
  await mkdir(ROOT, { recursive: true })
  tempDir = await mkdtemp(join(ROOT, 'test-'))
})

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true })
})

function install(signal = new AbortController().signal) {
  return installOld({
    installDir: tempDir,
    packages,
    signal,
    logger: silentLogger,
  })
}

describe('installOld package manager selection', () => {
  it('uses npm when Windows cannot resolve pnpm', async () => {
    child.mockRejectedValueOnce(new SidegresError('UPGRADE_FAILED', 'where.exe exited with code 1', {
      details: { code: 1 },
    }))

    await install()

    expect(child).toHaveBeenCalledTimes(2)
    expect(child).toHaveBeenNthCalledWith(1, expect.stringMatching(resolver), ['/q', 'pnpm'], expect.objectContaining({ shell: false }))
    expect(child).toHaveBeenNthCalledWith(2, 'npm', expect.arrayContaining(['install', ...packages]), expect.objectContaining({ shell: true }))
  })

  it('keeps the original Windows pnpm install failure', async () => {
    const failure = new SidegresError('UPGRADE_FAILED', 'pnpm could not reach registry', {
      details: { code: 1 },
    })
    child.mockResolvedValueOnce({ stdout: '', stderr: '' }).mockRejectedValueOnce(failure)

    await expect(install()).rejects.toMatchObject({ cause: failure })
    expect(child).toHaveBeenCalledTimes(2)
    expect(child).toHaveBeenNthCalledWith(2, 'pnpm', expect.arrayContaining(['add', ...packages]), expect.objectContaining({ shell: true }))
  })

  it('propagates cancellation before choosing a package manager', async () => {
    const controller = new AbortController()
    const aborted = Object.assign(new Error('cancelled'), { name: 'AbortError', code: 'ABORT_ERR' })
    child.mockImplementationOnce(async () => {
      controller.abort()
      throw aborted
    })

    await expect(install(controller.signal)).rejects.toMatchObject({ cause: aborted })
    expect(child).toHaveBeenCalledTimes(1)
    expect(child).toHaveBeenCalledWith(expect.stringMatching(resolver), ['/q', 'pnpm'], expect.objectContaining({ signal: controller.signal }))
  })

  it('uses a direct npm fallback for Unix pnpm ENOENT', async () => {
    host.platform = 'linux'
    child.mockRejectedValueOnce(Object.assign(new Error('pnpm not found'), { code: 'ENOENT' }))

    await install()

    expect(child).toHaveBeenCalledTimes(2)
    expect(child).toHaveBeenNthCalledWith(1, 'pnpm', expect.arrayContaining(['add', ...packages]), expect.objectContaining({ shell: false }))
    expect(child).toHaveBeenNthCalledWith(2, 'npm', expect.arrayContaining(['install', ...packages]), expect.objectContaining({ shell: false }))
  })
})
