import type { Buffer } from 'node:buffer'
import type { ChildProcessByStdio } from 'node:child_process'
import type { Readable } from 'node:stream'
import { spawn } from 'node:child_process'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

/** The built binary (`test/globalSetup.ts` runs `pnpm build`). */
export const BUILT_CLI = fileURLToPath(new URL('../../dist/cli/main.mjs', import.meta.url))

export interface CliOptions {
  env?: Record<string, string>
  cwd?: string
  /** Node flags before the script. */
  nodeArgs?: readonly string[]
}

export interface CliResult {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}

/** Kept: test guards from `vitest.config.ts`. */
const PASSED_ENV = new Set(['SIDEGRES_SEED_UPDATE_CHECK'])
const OWN_ENV = /^SIDEGRES_|^NO_COLOR$/

/** The caller's environment without settings the tests did not ask for. */
function cliEnv(env: Record<string, string> = {}) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => PASSED_ENV.has(key) || !OWN_ENV.test(key)))
  return {
    ...base,
    ...env,
  }
}

type CliChild = ChildProcessByStdio<null, Readable, Readable>

/** Every child started by these helpers until it exits; `killCliServers` ends the ones a test left behind. */
const running = new Set<CliChild>()

/** Spawns `sidegres <args>` without waiting; `startCli` and `runCli` build on it. */
export function spawnCli(args: readonly string[], options: CliOptions) {
  const coverageDir = process.env.SIDEGRES_TEST_CLI_COVERAGE_DIR
  const childEnv = cliEnv(options.env)
  if (coverageDir) {
    childEnv.NODE_V8_COVERAGE = coverageDir
  }
  const child: CliChild = spawn(process.execPath, [
    ...(options.nodeArgs ?? []),
    process.env.SIDEGRES_TEST_CLI || BUILT_CLI,
    ...args,
  ], {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(options.cwd === undefined
      ? {}
      : { cwd: options.cwd }),
  })
  const output = { stdout: '', stderr: '' }
  child.stdout.on('data', (chunk: Buffer) => {
    output.stdout += chunk.toString()
  })
  child.stderr.on('data', (chunk: Buffer) => {
    output.stderr += chunk.toString()
  })
  const result = new Promise<CliResult>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal, ...output }))
  })
  running.add(child)
  void result.then(() => running.delete(child))
  return { child, output, result }
}

/** Runs `sidegres <args>` to completion. */
export function runCli(args: readonly string[], options: CliOptions = {}) {
  return spawnCli(args, options).result
}

export async function queryCli(port: number, sql: string) {
  const client = new pg.Client({ connectionString: `postgres://postgres@127.0.0.1:${port}/postgres` })
  client.on('error', () => {})
  try {
    await client.connect()
    return await client.query(sql)
  }
  finally {
    await client.end().catch(() => {})
  }
}

export interface CliServer {
  child: CliChild
  port: number
  /** Output so far. */
  output: { readonly stdout: string, readonly stderr: string }
  /** Resolves when the process has exited and its output is read. */
  result: Promise<CliResult>
}

/** SIGKILLs servers and commands a test left running, e.g. after a timeout (call in `afterEach`). */
export async function killCliServers() {
  const children = [...running]
  running.clear()
  await Promise.all(children.map(child => new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    child.once('close', () => resolve())
    child.kill('SIGKILL')
  })))
}

/** Requires the newline: a chunk may end inside the number. */
const LISTENING = /^listening on port (\d+)\r?\n/m

/**
 * `sidegres start --host 127.0.0.1 --no-interactive <args>`; port 0 and memory mode unless `args`/`env` say otherwise.
 * Resolves once the listening line is on stdout; rejects with the exit code and stderr if the process ends first.
 */
export async function startCli(args: readonly string[] = [], options: CliOptions = {}): Promise<CliServer> {
  const addressed = args.includes('--port') || options.env?.SIDEGRES_PORT !== undefined
  const located = ['--dir', '--data-dir', '--memory'].some(flag => args.includes(flag)) || options.env?.SIDEGRES_DATA_DIR !== undefined
  const { child, output, result } = spawnCli([
    'start',
    '--host',
    '127.0.0.1',
    '--no-interactive',
    ...(addressed
      ? []
      : ['--port', '0']),
    ...(located
      ? []
      : ['--memory']),
    ...args,
  ], options)
  const port = await new Promise<number>((resolve, reject) => {
    function check() {
      const match = LISTENING.exec(output.stdout)
      if (match) {
        child.stdout.off('data', check)
        resolve(Number(match[1]))
      }
    }
    child.stdout.on('data', check)
    void result.then(({ code, signal, stderr }) => reject(new Error(`sidegres exited with code ${code ?? signal}: ${stderr}`)))
  })
  return { child, port, output, result }
}
