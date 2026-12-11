import { execFileSync } from 'node:child_process'
import process from 'node:process'

/**
 * V8 stack for the CLI, in KiB. PGlite's wasm frames run on V8's stack (Node's default is about 984 KiB): with it, deep
 * recursion overflows V8 before Postgres' own `max_stack_depth` check, and the engine dies instead of answering `54001`.
 */
export const STACK_SIZE_KB = 4000
/** Head room the native stack needs above V8's limit. */
export const NATIVE_MARGIN_KB = 1024
/** Set for the re-executed process (never re-execute twice); set by the user, it turns re-execution off. */
export const STACK_REEXEC_ENV = 'SIDEGRES_STACK_REEXEC'

const STACK_SIZE_FLAG = /^--stack[-_]size=(\d+)$/
const INSPECT_FLAG = /^--inspect(?:-brk|-wait|-port)?(?:=|$)/
/** Pure output: not worth a second Node start. */
const OUTPUT_ONLY_FLAGS = new Set(['--version', '-v', '--help', '-h'])

export interface StackReexecInput {
  /** `process.argv`: the Node binary, the script, then the arguments. */
  argv: readonly string[]
  execArgv: readonly string[]
  env: Readonly<Record<string, string | undefined>>
  platform: NodeJS.Platform
  /** The soft stack limit of the main thread in KiB; `null` = unlimited, `undefined` = unknown. */
  readStackLimitKb: () => number | null | undefined
}

/** The `--stack-size` the process runs with (the last one wins in V8), or `null`. */
export function configuredStackSizeKb(execArgv: readonly string[]): number | null {
  let size: number | null = null
  for (const [index, arg] of execArgv.entries()) {
    const value = STACK_SIZE_FLAG.exec(arg)?.[1] ?? (/^--stack[-_]size$/.test(arg)
      ? execArgv[index + 1]
      : undefined)
    if (value !== undefined && /^\d+$/.test(value)) {
      size = Number(value)
    }
  }
  return size
}

function outputOnly(args: readonly string[]) {
  const end = args.indexOf('--')
  return (end === -1
    ? args
    : args.slice(0, end)).some(arg => OUTPUT_ONLY_FLAGS.has(arg))
}

function inspecting(input: StackReexecInput) {
  return input.execArgv.some(arg => INSPECT_FLAG.test(arg)) || (input.env.NODE_OPTIONS ?? '').split(/\s+/).some(arg => INSPECT_FLAG.test(arg))
}

/**
 * The arguments (after the Node binary) to re-execute the CLI with a larger V8 stack, or `null` when it already has one,
 * was re-executed before or opted out, prints only (`--version`, `--help`), runs under the inspector, or the native
 * stack cannot hold it (Windows, a low or unknown `ulimit -s`).
 */
export function stackReexecArgs(input: StackReexecInput): string[] | null {
  if (input.env[STACK_REEXEC_ENV] !== undefined || input.platform === 'win32' || inspecting(input) || outputOnly(input.argv.slice(2))) {
    return null
  }
  const configured = configuredStackSizeKb(input.execArgv)
  if (configured !== null && configured >= STACK_SIZE_KB) {
    return null
  }
  const script = input.argv[1]
  if (script === undefined) {
    return null
  }
  const limit = input.readStackLimitKb()
  if (limit === undefined || (limit !== null && limit < STACK_SIZE_KB + NATIVE_MARGIN_KB)) {
    return null
  }
  return [
    ...input.execArgv,
    `--stack-size=${STACK_SIZE_KB}`,
    script,
    ...input.argv.slice(2),
  ]
}

/** `ulimit -s` of a POSIX shell (KiB on Linux and macOS). */
export function readStackLimitKb(): number | null | undefined {
  try {
    const output = execFileSync('/bin/sh', ['-c', 'ulimit -s'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (output === 'unlimited') {
      return null
    }
    return /^\d+$/.test(output)
      ? Number(output)
      : undefined
  }
  catch {
    return undefined
  }
}

export interface ReexecDeps extends StackReexecInput {
  /** Removed from here before re-executing, so commands the CLI spawns decide for themselves. */
  env: Record<string, string | undefined>
  execPath: string
  execve: ((file: string, args: readonly string[], env: Record<string, string | undefined>) => void) | undefined
}

function processDeps(): ReexecDeps {
  return {
    argv: process.argv,
    execArgv: process.execArgv,
    env: process.env,
    platform: process.platform,
    execPath: process.execPath,
    execve: process.execve,
    readStackLimitKb,
  }
}

const EXECVE_WARNING = /\bprocess\.execve\b/

/** Runs `run` without Node's ExperimentalWarning for `process.execve` (printed only once `execve` failed). */
function withoutExecveWarning(run: () => void) {
  const original = process.emitWarning
  process.emitWarning = (warning: string | Error, ...rest: unknown[]) => {
    const text = typeof warning === 'string'
      ? warning
      : warning.message
    if (!EXECVE_WARNING.test(text)) {
      Reflect.apply(original, process, [warning, ...rest])
    }
  }
  try {
    run()
  }
  finally {
    process.emitWarning = original
  }
}

/**
 * Replaces this process with one that has the larger stack, keeping pid, stdio, terminal, signals and exit code
 * (`execve`, no child). Returns when no re-execution is needed or possible.
 */
export function reexecWithLargerStack(deps: ReexecDeps = processDeps()) {
  const args = deps.execve === undefined
    ? null
    : stackReexecArgs(deps)
  delete deps.env[STACK_REEXEC_ENV]
  const execve = deps.execve
  if (args === null || execve === undefined) {
    return
  }
  try {
    withoutExecveWarning(() => execve(deps.execPath, [deps.execPath, ...args], { ...deps.env, [STACK_REEXEC_ENV]: '1' }))
  }
  catch {
    // Keep running with the default stack.
  }
}
