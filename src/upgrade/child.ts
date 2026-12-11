import type { Logger } from '../logger.ts'
import { spawn } from 'node:child_process'
import { copyFile } from 'node:fs/promises'
import process from 'node:process'
import { basename, join } from 'pathe'
import { SidegresError } from '../errors.ts'
import { errorMessage } from '../transfer/sql/apply.ts'
import { childScript } from './paths.ts'

const MAX_OUTPUT = 64 * 1024
const STOP_GRACE_MS = 5_000

export interface RunProcessOptions {
  cwd: string
  signal: AbortSignal
  logger: Logger
  env?: NodeJS.ProcessEnv
  /** Needed on Windows for `.cmd` shims such as `pnpm` and `npm`. */
  shell?: boolean
}

export interface ProcessOutput {
  stdout: string
  stderr: string
}

function appendCapped(current: string, chunk: string) {
  const next = current + chunk
  return next.length > MAX_OUTPUT
    ? next.slice(-MAX_OUTPUT)
    : next
}

function aborted(signal: AbortSignal) {
  return Object.assign(new Error('The operation was aborted', { cause: signal.reason }), {
    name: 'AbortError',
    code: 'ABORT_ERR',
  })
}

/** Runs a command and collects output until close, including after cancellation. */
export function runProcess(command: string, args: string[], options: RunProcessOptions): Promise<ProcessOutput> {
  const { signal } = options
  if (signal.aborted) {
    return Promise.reject(aborted(signal))
  }
  const { promise, resolve, reject } = Promise.withResolvers<ProcessOutput>()
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: options.shell ?? false,
  })
  let killTimer: ReturnType<typeof setTimeout> | undefined
  function stop() {
    child.kill('SIGTERM')
    killTimer = setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS)
    killTimer.unref()
  }
  signal.addEventListener('abort', stop, { once: true })

  let spawnError: Error | undefined
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    stdout = appendCapped(stdout, chunk)
  })
  child.stderr.on('data', (chunk: string) => {
    stderr = appendCapped(stderr, chunk)
  })
  child.on('error', (error) => {
    spawnError ??= error
  })
  child.once('close', (code, exitSignal) => {
    signal.removeEventListener('abort', stop)
    clearTimeout(killTimer)
    options.logger.debug(`${command} ${args.join(' ')} exited with ${code ?? exitSignal}`)
    if (signal.aborted) {
      reject(aborted(signal))
      return
    }
    if (spawnError !== undefined) {
      reject(spawnError)
      return
    }
    if (code === 0) {
      resolve({ stdout, stderr })
      return
    }
    const output = stderr.trim() || stdout.trim()
    reject(new SidegresError('UPGRADE_FAILED', `${command} exited with ${code === null
      ? `signal ${exitSignal}`
      : `code ${code}`}${output === ''
      ? ''
      : `:\n${output}`}`, {
      details: {
        command,
        args,
        code,
        signal: exitSignal,
        stderr: output,
      },
    }))
  })
  return promise
}

/**
 * Copies a child script into `installDir` and returns the copy's path. ESM resolves bare imports from the importing file's
 * location, not from `cwd`, so only a staged copy sees the old packages in `installDir/node_modules`.
 */
export async function stageChild(name: string, installDir: string, source: string = childScript(name)) {
  const target = join(installDir, basename(name))
  await copyFile(source, target)
  return target
}

/** Runs a (staged) child script with this Node binary. Non-zero exit or a spawn error is `UPGRADE_FAILED`. */
export async function runNodeChild(script: string, args: string[], options: RunProcessOptions) {
  try {
    return await runProcess(process.execPath, [script, ...args], { ...options, shell: false })
  }
  catch (error) {
    if (error instanceof SidegresError) {
      throw error
    }
    throw new SidegresError('UPGRADE_FAILED', `Could not run ${script}: ${errorMessage(error)}`, { cause: error })
  }
}
