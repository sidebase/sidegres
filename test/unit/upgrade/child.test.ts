import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { silentLogger } from '../../../src/logger.ts'
import { runNodeChild, runProcess, stageChild } from '../../../src/upgrade/index.ts'

const ROOT = fileURLToPath(new URL('../../.tmp/upgrade-child', import.meta.url))

let caseDir: string
let installDir: string
let source: string

beforeEach(async (context) => {
  caseDir = join(ROOT, `${process.pid}-${context.task.id}`)
  installDir = join(caseDir, 'install')
  const pkgDir = join(installDir, 'node_modules', 'sidegres-fake-old')
  await rm(caseDir, { recursive: true, force: true })
  await mkdir(pkgDir, { recursive: true })
  await writeFile(join(installDir, 'package.json'), JSON.stringify({ name: 'sidegres-upgrade', private: true, type: 'module' }))
  await writeFile(join(pkgDir, 'package.json'), JSON.stringify({
    name: 'sidegres-fake-old',
    version: '0.0.1',
    type: 'module',
    exports: './index.js',
  }))
  await writeFile(join(pkgDir, 'index.js'), 'export const version = \'0.0.1\'\n')
  const scripts = join(caseDir, 'children')
  await mkdir(scripts, { recursive: true })
  source = join(scripts, 'probe.mjs')
  await writeFile(source, 'import { version } from \'sidegres-fake-old\'\nprocess.stdout.write(version)\n')
})

it.skipIf(process.platform === 'win32')('waits for the child to finish shutting down after cancellation', async () => {
  const script = join(caseDir, 'shutdown.mjs')
  const ready = join(caseDir, 'ready')
  const stopping = join(caseDir, 'stopping')
  const release = join(caseDir, 'release')
  const stopped = join(caseDir, 'stopped')
  await writeFile(script, `
import { existsSync, watch, writeFileSync } from 'node:fs'
import process from 'node:process'
const [cwd, ready, stopping, release, stopped] = process.argv.slice(2)
process.on('SIGTERM', () => {
  const finish = () => {
    if (existsSync(release)) {
      writeFileSync(stopped, '')
      process.exit(0)
    }
  }
  watch(cwd, finish)
  writeFileSync(stopping, '')
  finish()
})
setInterval(() => {}, 1_000)
writeFileSync(ready, '')
`)
  const controller = new AbortController()
  const settled = vi.fn<(value: unknown) => unknown>(value => value)
  const result = runProcess(process.execPath, [
    script,
    caseDir,
    ready,
    stopping,
    release,
    stopped,
  ], {
    cwd: caseDir,
    signal: controller.signal,
    logger: silentLogger,
  }).then(settled, settled)
  try {
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true))
    controller.abort()
    await vi.waitFor(() => expect(existsSync(stopping)).toBe(true))
    expect(settled).not.toHaveBeenCalled()
  }
  finally {
    controller.abort()
    await writeFile(release, '')
    await result
    await vi.waitFor(() => expect(existsSync(stopped)).toBe(true))
  }
  await expect(result).resolves.toMatchObject({ name: 'AbortError', code: 'ABORT_ERR' })
})

afterEach(async () => {
  await rm(caseDir, { recursive: true, force: true })
})

describe('stageChild', () => {
  const options = () => ({ cwd: installDir, signal: new AbortController().signal, logger: silentLogger })

  it('lets a staged child import packages installed in installDir', async () => {
    const staged = await stageChild('probe.mjs', installDir, source)
    expect(staged).toBe(join(installDir, 'probe.mjs'))
    const { stdout } = await runNodeChild(staged, [], options())
    expect(stdout).toBe('0.0.1')
  })

  it('does not resolve them for an unstaged child, even with installDir as cwd', async () => {
    await expect(runNodeChild(source, [], options())).rejects.toMatchObject({
      code: 'UPGRADE_FAILED',
      message: expect.stringContaining('sidegres-fake-old'),
    })
  })
})
