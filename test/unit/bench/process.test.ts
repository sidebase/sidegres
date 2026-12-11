import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createScope } from '../../../bench/verify/process.ts'

describe('benchmark child output', () => {
  const scratch = fileURLToPath(new URL('../../.tmp', import.meta.url))
  let directory: string
  let scope: ReturnType<typeof createScope>

  beforeEach(async () => {
    await mkdir(scratch, { recursive: true })
    directory = await mkdtemp(join(scratch, 'verify-output-'))
    scope = createScope(directory)
  })

  afterEach(async () => {
    await scope.close()
    await rm(directory, { recursive: true, force: true })
  })

  it('waits for a split stdout line even when stderr arrives between its fragments', async () => {
    const gate = join(directory, 'continue')
    const script = `
      const { watch, writeSync } = require('node:fs');
      const root = process.argv[1];
      watch(root, (_, filename) => {
        if (filename === 'continue') writeSync(1, '5432 secret\\n');
      });
      writeSync(1, 'started\\nlistening on port ');
      writeSync(2, 'warning\\n');
    `
    scope.hide('secret')
    const child = scope.launch('server', process.execPath, ['-e', script, directory])
    await child.waitForOutput('startup progress', 2_000, output => output.includes('started\n') && output.includes('warning\n')
      ? true
      : undefined)

    const selectPort = (output: string) => /^listening on port (\d+) \[redacted\]$/m.exec(output)?.[1]
    const port = child.waitForOutput('port', 2_000, selectPort)
    await writeFile(gate, '')
    await expect(port).resolves.toBe('5432')
    await expect(child.waitForOutput('already received port', 2_000, selectPort)).resolves.toBe('5432')
  })

  it('rejects when the child exits before printing the banner', async () => {
    const child = scope.launch('server', process.execPath, ['-e', 'process.exit(42)'])
    await expect(child.waitForOutput('port', 30_000, () => undefined)).rejects.toThrow('server exited unexpectedly (42)')
  })

  it('dismisses timed-out and failing selectors while the child is still alive', async () => {
    const child = scope.launch('server', process.execPath, ['-e', 'setInterval(() => {}, 1_000)'])
    const selector = vi.fn(() => undefined)
    await expect(child.waitForOutput('port', 10, selector)).rejects.toThrow('Timed out waiting for port')
    await expect(child.waitForOutput('port', 2_000, () => {
      throw new Error('invalid port')
    })).rejects.toThrow('invalid port')

    const stopped = expect(child.waitForOutput('port', 30_000, () => undefined)).rejects.toThrow('server stopped while waiting for port')
    await scope.close()
    await stopped
    expect(selector).toHaveBeenCalledOnce()
  })
})
