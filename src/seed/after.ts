import type { ChildProcess } from 'node:child_process'
import type { Logger } from '../logger.ts'
import type { AfterContext, SeedAfter } from './define.ts'
import { execFile, spawn } from 'node:child_process'
import process from 'node:process'
import { z } from 'zod'
import { adoptForeignError, SidegresError } from '../errors.ts'
import { escapeControl } from '../logger.ts'

export const AFTER_OUTPUT_LINES = 200
/** Longest kept line of `after` output; longer lines end in `…`. */
export const AFTER_OUTPUT_LINE_CHARS = 4096

function clip(line: string): string {
  return line.length > AFTER_OUTPUT_LINE_CHARS
    ? `${line.slice(0, AFTER_OUTPUT_LINE_CHARS)}…`
    : line
}
/** Lines of a failed `after` command shown with its error. */
export const AFTER_TAIL_LINES = 10
const AFTER_TAIL_LINE_CHARS = 500

const afterFailure = z.object({
  afterOutput: z.string(),
})

/** The last non-empty output lines of a failed `after` command, raw (escape them for a terminal); empty for any other error. */
export function afterOutputTail(error: unknown): string[] {
  if (!(error instanceof SidegresError) || error.code !== 'SEED_FAILED')
    return []
  const after = afterFailure.safeParse(error.details)
  return after.success
    ? after.data.afterOutput
        .split('\n')
        .filter(line => line.trim() !== '')
        .slice(-AFTER_TAIL_LINES)
        .map(line => line.length > AFTER_TAIL_LINE_CHARS
          ? `${line.slice(0, AFTER_TAIL_LINE_CHARS)}…`
          : line)
    : []
}
const KILL_GRACE_MS = 2000
/** After exit, how long to wait for stdio to close (a grandchild may hold the pipes). */
const STDIO_GRACE_MS = 1000
const TICK_MS = 1000

export interface RunAfterOptions {
  after: SeedAfter
  /** Temporary wire URL of the staged instance. */
  url: string
  /** Resolved seed directory. */
  dir: string
  /** Config directory. */
  cwd: string
  params: Record<string, unknown>
  signal: AbortSignal
  timeoutMs?: number
  logger: Logger
  onTick?: (elapsedMs: number) => void
  /** Each non-blank output line of a command; replaces the `after:` debug log line. */
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void
}

type AfterStream = 'stdout' | 'stderr'

class OutputTail {
  readonly lines: string[] = []
  private partial = new Map<AfterStream, string>()
  private readonly logger: Logger
  private readonly onLine: RunAfterOptions['onLine']

  constructor(logger: Logger, onLine?: RunAfterOptions['onLine']) {
    this.logger = logger
    this.onLine = onLine
  }

  push(stream: AfterStream, chunk: string): void {
    const parts = chunk.split(/\r?\n/)
    const rest = parts.pop() ?? ''
    let partial = this.partial.get(stream) ?? ''
    for (const part of parts) {
      this.add(stream, clip(partial + part))
      partial = ''
    }
    // A line without an end is kept only up to the cap; the rest of it is dropped.
    this.partial.set(stream, clip(partial + rest))
  }

  flush(): void {
    for (const [stream, rest] of this.partial) {
      if (rest !== '')
        this.add(stream, rest)
    }
    this.partial.clear()
  }

  text(): string {
    return this.lines.join('\n')
  }

  private add(stream: AfterStream, line: string): void {
    if (this.onLine === undefined)
      this.logger.debug(`after: ${escapeControl(line)}`)
    // Blank lines would push the diagnostic out of the tail.
    if (line.trim() === '')
      return
    try {
      this.onLine?.(line, stream)
    }
    catch (error) {
      // Runs inside the child's `data` handler: a throw would be uncaught.
      this.logger.debug('after: line consumer failed:', error)
    }
    this.lines.push(line)
    if (this.lines.length > AFTER_OUTPUT_LINES)
      this.lines.shift()
  }
}

function abortedError(): SidegresError {
  return new SidegresError('ABORTED', 'The seed after command was aborted')
}

function failed(message: string, afterOutput: string, exitCode: number | null, cause?: unknown): SidegresError {
  return new SidegresError('SEED_FAILED', message, {
    details: { phase: 'after', afterOutput, exitCode },
    ...(cause === undefined
      ? {}
      : { cause }),
  })
}

/** Safe display name of `after`: its executable (leading `NAME=value` skipped) or `function`; arguments may hold secrets. */
export function afterLabel(after: SeedAfter): string {
  if (typeof after === 'function')
    return 'function'
  if (typeof after !== 'string')
    return after[0] || 'command'
  for (const word of after.trim().split(/\s+/)) {
    // Quotes, escapes or substitutions: the split may land inside a value.
    if (/["'\\$`(]/.test(word))
      return 'command'
    // Any name before `=` (not a path): an assignment.
    if (!/^[^=/]+=/.test(word))
      return word || 'command'
  }
  return 'command'
}

/** `after` for the local TUI title: the executable (as `afterLabel`), then ` …` when arguments follow; arguments may hold secrets. */
export function afterCommand(after: SeedAfter): string {
  const label = afterLabel(after)
  if (typeof after === 'function' || label === 'command')
    return label
  const words = typeof after === 'string'
    ? after.trim().split(/\s+/)
    : after
  return words.indexOf(label) < words.length - 1
    ? `${label} …`
    : label
}

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined)
    return
  if (process.platform === 'win32') {
    execFile('taskkill', [
      '/pid',
      String(child.pid),
      '/T',
      '/F',
    ], () => {})
    return
  }
  try {
    process.kill(-child.pid, signal)
  }
  catch {
    // ESRCH: the group is gone already.
    if (child.exitCode === null && child.signalCode === null)
      child.kill(signal)
  }
}

type Stop = { reason: 'abort' } | { reason: 'timeout' }

function runCommand(after: string | string[], options: RunAfterOptions, env: NodeJS.ProcessEnv, stop: Promise<Stop>): Promise<void> {
  const tail = new OutputTail(options.logger, options.onLine)
  const command = afterLabel(after)
  return new Promise((resolve, reject) => {
    let stopped: Stop | null = null
    let stdioTimer: NodeJS.Timeout | undefined
    let settled = false

    const detached = process.platform !== 'win32'
    const child = typeof after === 'string'
      ? spawn(after, {
          cwd: options.cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached,
          shell: true,
        })
      : spawn(after[0] ?? '', after.slice(1), {
          cwd: options.cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached,
        })

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => tail.push('stdout', chunk))
    child.stderr.on('data', (chunk: string) => tail.push('stderr', chunk))

    function finish(error: SidegresError | null): void {
      if (settled)
        return
      settled = true
      clearTimeout(stdioTimer)
      tail.flush()
      if (error === null)
        resolve()
      else
        reject(error)
    }

    void stop.then((reason) => {
      if (settled)
        return
      stopped = reason
      killTree(child, 'SIGTERM')
      // Not cleared when the direct child exits: grandchildren in the group may still run. Not unref'd either.
      setTimeout(killTree, KILL_GRACE_MS, child, 'SIGKILL')
    })

    child.on('error', (error) => {
      tail.flush()
      finish(failed(`Seed after command could not start (${command}): ${error.message}`, tail.text(), null, error))
    })

    function settle(code: number | null, signal: NodeJS.Signals | null): void {
      tail.flush()
      if (stopped?.reason === 'abort')
        return finish(abortedError())
      if (stopped?.reason === 'timeout')
        return finish(failed(`Seed after command timed out after ${options.timeoutMs} ms: ${command}`, tail.text(), code))
      if (code === 0)
        return finish(null)
      const how = code === null
        ? `was killed by ${signal ?? 'a signal'}`
        : `exited with code ${code}`
      finish(failed(`Seed after command ${how}: ${command}`, tail.text(), code))
    }

    child.on('exit', (code, signal) => {
      stdioTimer = setTimeout(() => {
        child.stdout.destroy()
        child.stderr.destroy()
        settle(code, signal)
      }, STDIO_GRACE_MS)
      stdioTimer.unref()
    })
    child.on('close', settle)
  })
}

async function runFunction(after: (ctx: AfterContext) => Promise<void>, options: RunAfterOptions, controller: AbortController, stop: Promise<Stop>): Promise<void> {
  const call = after({
    url: options.url,
    dir: options.dir,
    params: structuredClone(options.params),
    signal: controller.signal,
  })
  const outcome = await Promise.race([
    call.then(() => null, (error: unknown) => ({ error })),
    stop,
  ])
  if (outcome === null)
    return
  if ('reason' in outcome) {
    call.catch(() => {})
    if (outcome.reason === 'abort')
      throw abortedError()
    throw failed(`Seed after function timed out after ${options.timeoutMs} ms`, '', null)
  }
  const error = adoptForeignError(outcome.error)
  if (error instanceof SidegresError && error.code === 'ABORTED' && options.signal.aborted)
    throw error
  const message = error instanceof Error
    ? error.message
    : String(error)
  throw failed(`Seed after function failed: ${message}`, '', null, error)
}

/** Runs `after` against the staged instance; returns its duration in ms. */
export async function runAfter(options: RunAfterOptions): Promise<number> {
  if (options.signal.aborted)
    throw abortedError()
  const started = performance.now()
  const controller = new AbortController()
  let timeout: NodeJS.Timeout | undefined
  let onAbort: (() => void) | undefined
  const stop = new Promise<Stop>((resolve) => {
    onAbort = () => {
      controller.abort()
      resolve({ reason: 'abort' })
    }
    options.signal.addEventListener('abort', onAbort, { once: true })
    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timeout = setTimeout(() => {
        controller.abort()
        resolve({ reason: 'timeout' })
      }, options.timeoutMs)
    }
  })
  const ticker = options.onTick === undefined
    ? undefined
    : setInterval(() => options.onTick?.(performance.now() - started), TICK_MS)

  try {
    if (typeof options.after === 'function') {
      await runFunction(options.after, options, controller, stop)
    }
    else {
      if (Array.isArray(options.after) && (options.after.length === 0 || options.after[0] === ''))
        throw failed('Seed after command is an empty array', '', null)
      const env = {
        ...process.env,
        SIDEGRES_SEED_URL: options.url,
        DATABASE_URL: options.url,
        DIRECT_DATABASE_URL: options.url,
        SIDEGRES_SEED: '1',
      }
      await runCommand(options.after, options, env, stop)
    }
    return Math.round(performance.now() - started)
  }
  finally {
    clearTimeout(timeout)
    clearInterval(ticker)
    if (onAbort !== undefined)
      options.signal.removeEventListener('abort', onAbort)
  }
}
