import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import process from 'node:process'
import { afterEach, describe, expect, it } from 'vitest'
import { NATIVE_MARGIN_KB, readStackLimitKb, STACK_SIZE_KB } from '../../../src/cli/stack.ts'
import { killCliServers, startCli } from '../../helpers/cli.ts'
import { WireClient } from '../../helpers/wire.ts'

afterEach(killCliServers)

const HAS_PROC = existsSync('/proc/self/cmdline')
const NATIVE_STACK_KB = readStackLimitKb()

/** The native stack (`ulimit -s`, `null` = unlimited) holds a V8 stack of `kb`. */
function nativeHolds(kb: number) {
  return NATIVE_STACK_KB === null || (NATIVE_STACK_KB !== undefined && NATIVE_STACK_KB >= kb + NATIVE_MARGIN_KB)
}

/** What the CLI needs to re-execute itself; without it, it runs as started (covered by the unit tests). */
const REEXECS = process.platform !== 'win32' && typeof process.execve === 'function' && nativeHolds(STACK_SIZE_KB)

async function nodeArgs(pid: number | undefined) {
  return (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0').filter(arg => arg.startsWith('--stack-size'))
}

// The CLI re-executes itself with a larger V8 stack; with Node's default, these ended the engine.
describe('cli: stack depth', () => {
  it.skipIf(!REEXECS)('answers an endlessly recursive SQL function with 54001 and keeps serving', { timeout: 60_000 }, async () => {
    const server = await startCli()
    const client = await WireClient.connect(server.port)
    const result = await client.query(`create function inf() returns int as 'select inf()' language sql; select inf()`)
    expect(client.errorCodes).toEqual(['54001'])
    expect(result.errors[0]).toContain('stack depth limit exceeded')
    expect((await client.query(`select (repeat('[', 100000) || repeat(']', 100000))::jsonb is not null`)).errors).toHaveLength(1)
    expect((await client.query('select 1')).rows).toEqual([
      ['1'],
    ])
    client.close()

    server.child.kill('SIGINT')
    const exit = await server.result
    expect(exit.code).toBe(0)
    expect(exit.stdout).toContain('SIGINT received, shutting down')
  })

  it.skipIf(!HAS_PROC || !REEXECS)('keeps its pid and adds --stack-size', async () => {
    const server = await startCli()
    expect(await nodeArgs(server.child.pid)).toEqual(['--stack-size=4000'])
  })

  it.skipIf(!HAS_PROC || !nativeHolds(5000))('does not re-execute when started with enough stack', async () => {
    const server = await startCli([], {
      nodeArgs: ['--stack-size=5000'],
    })
    expect(await nodeArgs(server.child.pid)).toEqual(['--stack-size=5000'])
  })
})
