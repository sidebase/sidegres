import { join } from 'pathe'
import { afterAll, afterEach, expect, it } from 'vitest'
import { killCliServers, runCli, startCli } from '../../helpers/cli.ts'
import { tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('cli-lazy')
afterEach(killCliServers)
afterAll(dirs.cleanup)

const hook = new URL('../../fixtures/cli-module-guard.mjs', import.meta.url).href
const env = { NODE_OPTIONS: `--import=${hook}`, CLI_TEST_SKIP_ENGINE: '1' }

it.each([
  [
    ['--version'],
    /^\d+\.\d+\.\d+/,
  ],
  [
    ['--help'],
    /Start the server/,
  ],
  [
    ['start', '--help'],
    /--borrow-ms/,
  ],
  [
    ['snapshot', 'restore', '--help'],
    /Replace the database/,
  ],
])('prints %j without loading the engine or splash', async (args, output) => {
  const result = await runCli(args, { env })
  expect(result.code, result.stderr).toBe(0)
  expect(result.stdout).toMatch(output)
})

it('skips splash on piped start and keeps online status and stop free of the engine', async () => {
  const dir = join(await dirs.create('online'), 'home')
  const server = await startCli(['--dir', dir], {
    env: { NODE_OPTIONS: env.NODE_OPTIONS },
  })
  const status = await runCli(['status', '--dir', dir, '--json'], { env })
  expect(status.code, status.stderr).toBe(0)
  expect(status.stdout).toContain('"running": true')
  const stop = await runCli(['stop', '--dir', dir], { env })
  expect(stop.code, stop.stderr).toBe(0)
  expect((await server.result).code).toBe(0)
})
