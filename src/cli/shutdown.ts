import type { Logger } from '../logger.ts'
import type { QuitReason } from './tui/prompts.ts'
import { constants } from 'node:os'
import process from 'node:process'

export const SHUTDOWN_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const

export interface Closable {
  close: () => Promise<void>
}

export interface ShutdownDeps {
  logger: Logger
  on?: (signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void) => unknown
  exit?: (code: number) => void
}

export interface RequestOptions {
  silent?: boolean
  exitCode?: number
  signal?: NodeJS.Signals
}

/** A quit from a prompt: Ctrl+C stands for SIGINT (startup exits 130, like on the signal), `q` exits 0. */
export function quitRequest(reason: QuitReason): RequestOptions {
  return reason === 'interrupt'
    ? { silent: true, signal: 'SIGINT' }
    : { silent: true }
}

export interface Shutdown {
  /** Hands over the started server; closes it at once if a signal already arrived. */
  attach: (server: Closable) => void
  /** A signal arrived (possibly during startup). */
  readonly requested: boolean
  /** Aborted on the first request; stops startup work such as the startup seed. */
  readonly signal: AbortSignal
  /** Same as a signal, e.g. from the `q` key. */
  /**
   * `silent`: the caller already told the user (e.g. the `q` line). `exitCode`: after the close (default 0). `signal`: the
   * request stands for that signal (e.g. Ctrl+C read by the splash).
   */
  request: (reason: string, options?: RequestOptions) => void
  /** Exit code when the request aborted startup (e.g. the startup seed): 128 + the signal number for a signal, like a shell. */
  readonly startupAbortExitCode: number
  /**
   * Ignores SIGINT until the returned function is called: Ctrl+C in a child sharing the terminal (`psql`)
   * reaches the whole foreground process group.
   */
  ignoreInterrupts: () => () => void
}

/**
 * Installed before startup: the first signal closes the server (as soon as it is ready) and exits 0,
 * a second signal forces exit 1.
 */
export function installShutdown(deps: ShutdownDeps): Shutdown {
  const on = deps.on ?? ((signal, listener) => process.on(signal, listener))
  const exit = deps.exit ?? (code => process.exit(code))
  let server: Closable | null = null
  let requested = false
  const controller = new AbortController()
  let ignoringInterrupts = 0
  let exitCode = 0
  let startupAbortExitCode = 0

  function closeAndExit(target: Closable) {
    target.close().then(() => exit(exitCode), (error: unknown) => {
      deps.logger.error(`Shutdown failed: ${error instanceof Error
        ? error.message
        : String(error)}`)
      exit(1)
    })
  }

  function request(reason: string, options: RequestOptions = {}) {
    if (requested) {
      exit(1)
      return
    }
    requested = true
    exitCode = options.exitCode ?? 0
    startupAbortExitCode = options.signal === undefined
      ? exitCode
      : 128 + constants.signals[options.signal]
    if (options.silent !== true)
      deps.logger.info(`${reason}, shutting down`)
    controller.abort()
    if (server !== null) {
      closeAndExit(server)
    }
  }

  for (const signal of SHUTDOWN_SIGNALS) {
    on(signal, (received) => {
      if (received === 'SIGINT' && ignoringInterrupts > 0) {
        return
      }
      request(`${received} received`, { signal: received })
    })
  }

  return {
    attach(target) {
      server = target
      if (requested) {
        closeAndExit(target)
      }
    },
    get requested() {
      return requested
    },
    get startupAbortExitCode() {
      return startupAbortExitCode
    },
    signal: controller.signal,
    request,
    ignoreInterrupts() {
      ignoringInterrupts++
      let active = true
      return () => {
        if (active) {
          active = false
          ignoringInterrupts--
        }
      }
    },
  }
}
