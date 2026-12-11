import { existsSync } from 'node:fs'
import { join } from 'pathe'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { killCliServers, startCli } from '../../helpers/cli.ts'
import { tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('cli-health')
afterEach(killCliServers)
afterAll(dirs.cleanup)

describe('cli: health file', () => {
  it('--health-file is created when listening and removed at shutdown', async () => {
    const root = await dirs.create('flag')
    const healthFile = join(root, 'nested', 'ready')
    const server = await startCli(['--health-file', healthFile])
    expect(existsSync(healthFile)).toBe(true)
    server.child.kill('SIGTERM')
    expect((await server.result).code).toBe(0)
    expect(existsSync(healthFile)).toBe(false)
  })

  it('resolves SIDEGRES_HEALTH_FILE relative to the working directory', async () => {
    const cwd = await dirs.create('environment')
    const healthFile = join(cwd, 'nested', 'ready')
    const server = await startCli([], {
      cwd,
      env: { SIDEGRES_HEALTH_FILE: 'nested/ready' },
    })
    expect(existsSync(healthFile)).toBe(true)
    server.child.kill('SIGTERM')
    expect((await server.result).code).toBe(0)
    expect(existsSync(healthFile)).toBe(false)
  })
})
