import type { UpgradeSource } from '../../../src/upgrade/index.ts'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { silentLogger } from '../../../src/logger.ts'
import { checkPgDump, parsePgDumpMajor, serverMethod } from '../../../src/upgrade/methods/server.ts'

const ROOT = fileURLToPath(new URL('../../.tmp/upgrade-server', import.meta.url))
const SOURCE: UpgradeSource = {
  major: '16',
  pglite: '0.2.13',
  tools: null,
  method: 'server',
}

let binDir: string

beforeEach(async (context) => {
  binDir = join(ROOT, `${process.pid}-${context.task.id}`)
  await mkdir(binDir, { recursive: true })
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(binDir, { recursive: true, force: true })
})

async function fakePgDump(version: string, body = `echo "pg_dump (PostgreSQL) ${version}"`) {
  const file = join(binDir, 'pg_dump')
  await writeFile(file, `#!/bin/sh\n${body}\n`)
  await chmod(file, 0o755)
  vi.stubEnv('PATH', binDir)
}

describe('parsePgDumpMajor', () => {
  it.each([
    ['pg_dump (PostgreSQL) 16.4', 16],
    ['pg_dump (PostgreSQL) 18.1 (Debian 18.1-1)', 18],
    ['pg_dump (PostgreSQL) 17devel', 17],
    ['something 15.2', 15],
    ['no version', null],
  ])('%s', (output, major) => {
    expect(parsePgDumpMajor(output)).toBe(major)
  })
})

describe('serverMethod.preflight', () => {
  it('installs only the old PGlite', () => {
    expect(serverMethod.packages(SOURCE)).toEqual(['@electric-sql/pglite@0.2.13'])
  })

  it('fails with an install hint when pg_dump is missing', async () => {
    vi.stubEnv('PATH', binDir)
    await expect(serverMethod.preflight?.(SOURCE, silentLogger, new AbortController().signal)).rejects.toMatchObject({
      code: 'UPGRADE_FAILED',
      message: expect.stringMatching(/pg_dump.*16 or newer[\s\S]*Install the PostgreSQL client tools/),
    })
  })

  it.skipIf(process.platform === 'win32')('rejects a pg_dump older than the source major', async () => {
    await fakePgDump('15.6')
    await expect(serverMethod.preflight?.(SOURCE, silentLogger, new AbortController().signal)).rejects.toMatchObject({
      code: 'UPGRADE_FAILED',
      message: expect.stringContaining('`pg_dump` 15 cannot dump Postgres 16'),
    })
  })

  it.skipIf(process.platform === 'win32')('accepts pg_dump 16 or newer', async () => {
    await fakePgDump('18.1')
    await expect(serverMethod.preflight?.(SOURCE, silentLogger, new AbortController().signal)).resolves.toBeUndefined()
  })

  it.skipIf(process.platform === 'win32')('stops the version check when the run is aborted', async () => {
    await fakePgDump('', `exec ${process.execPath} -e "setInterval(() => {}, 1000)"`)
    const controller = new AbortController()
    const check = checkPgDump(SOURCE, silentLogger, 60_000, controller.signal)
    controller.abort()
    await expect(check).rejects.toMatchObject({ code: 'ABORTED' })
  })

  it.skipIf(process.platform === 'win32')('gives up on a pg_dump --version that hangs', async () => {
    await fakePgDump('', `exec ${process.execPath} -e "setInterval(() => {}, 1000)"`)
    await expect(checkPgDump(SOURCE, silentLogger, 200)).rejects.toMatchObject({
      code: 'UPGRADE_FAILED',
      message: expect.stringContaining('did not finish within 200 ms'),
    })
  })
})
