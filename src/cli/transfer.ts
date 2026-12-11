import type { z } from 'zod'
import type { CallOptions, Method } from '../control/index.ts'
import type { SnapshotSelection } from '../home/index.ts'
import type { SeedService } from '../seed/index.ts'
import type { OperationOptions, TransferService } from '../transfer/index.ts'
import type { OnlineServer, RunnerTarget } from './runner.ts'
import type { TextSink } from './ui/logger.ts'
import process from 'node:process'
import { logLevelSchema } from '../config/index.ts'
import { SidegresError } from '../errors.ts'
import { inspectSnapshot, snapshotSelectionSchema } from '../home/index.ts'
import { withServerOrOffline } from './runner.ts'
import { resolveTarget } from './target.ts'
import { createCliLogger } from './ui/logger.ts'
import { progressLine } from './ui/progress.ts'
import { ask, isYes } from './ui/prompt.ts'

export interface TransferIo {
  stdout: TextSink
  stderr: TextSink
  /** stdin and stdout are terminals: questions may be asked. */
  interactive: boolean
  ask: (question: string) => Promise<string>
  cwd: string
  setExitCode: (code: number) => void
  /** Calls `abort` on Ctrl+C or SIGTERM while a transfer runs; returns the unsubscribe function. */
  onInterrupt: (abort: () => void) => () => void
  exit: (code: number) => void
}

export const defaultTransferIo: TransferIo = {
  stdout: process.stdout,
  stderr: process.stderr,
  interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  ask: question => ask(question, { input: process.stdin, output: process.stdout }),
  cwd: process.cwd(),
  setExitCode: (code) => {
    process.exitCode = code
  },
  onInterrupt: (abort) => {
    process.once('SIGINT', abort)
    process.once('SIGTERM', abort)
    return () => {
      process.off('SIGINT', abort)
      process.off('SIGTERM', abort)
    }
  },
  exit: code => process.exit(code),
}

/** Exit code of a process ended by SIGINT. */
const INTERRUPTED_EXIT_CODE = 130

/** `--yes` skips the question; without a terminal and without `--yes` the command fails with `USAGE`. */
export async function confirm(io: TransferIo, question: string, options: { yes: boolean, action: string }) {
  if (options.yes) {
    return true
  }
  if (!io.interactive) {
    throw new SidegresError('USAGE', `${options.action} needs confirmation; pass --yes`)
  }
  return isYes(await io.ask(`${question} [y/N] `))
}

export interface TransferCall<T> {
  method: Method
  params: unknown
  schema: z.ZodType<T>
  /** The same service method in-process, when no server runs. */
  offline: (transfer: TransferService, options: OperationOptions) => Promise<T>
  /** May create the home directory (import into a new directory). */
  createHome?: boolean
  /** Refuse a missing data directory offline instead of creating an empty one. */
  requireData?: boolean
  showDestination?: boolean
}

export interface SeedCall<T> {
  method: Method
  params: unknown
  schema: z.ZodType<T>
  /** The same seed service method in-process, when no server runs. */
  offline: (seed: SeedService, options: OperationOptions) => Promise<T>
}

interface TransferTarget {
  destination: string
  run: <T>(call: TransferCall<T>) => Promise<T>
  /** Like `run`; an older server without `method` gets `CONTROL_VERSION` with a restart hint. */
  runWithHint: <T>(call: TransferCall<T>) => Promise<T>
  /** Seed methods; an older server gets `CONTROL_VERSION` with a restart hint. */
  runSeed: <T>(call: SeedCall<T>) => Promise<T>
  inspectSnapshot: (name: string) => Promise<SnapshotSelection>
}

const RESTART_HINT = 'Restart the running server with this Sidegres version'

/** An older running server does not know `method`: `CONTROL_VERSION` with a restart hint instead of `CONTROL_INVALID`. */
export async function callOrRestartHint(server: OnlineServer, method: Method, params?: unknown, options: CallOptions & { purpose?: string } = {}): Promise<unknown> {
  const { purpose, ...callOptions } = options
  try {
    return await server.call(method, params, callOptions)
  }
  catch (error) {
    if (error instanceof SidegresError && error.code === 'CONTROL_INVALID' && [
      `unknown method "${method}"`,
      `method ${method} is not supported by the running server`,
    ].includes(error.message)) {
      const message = purpose === undefined
        ? `${RESTART_HINT}; it does not support ${method}.`
        : `${RESTART_HINT} to ${purpose}.`
      throw new SidegresError('CONTROL_VERSION', message, {
        cause: error,
        details: { method },
      })
    }
    throw error
  }
}

async function inspectOnlineSnapshot(server: OnlineServer, name: string): Promise<SnapshotSelection> {
  return snapshotSelectionSchema.parse(await callOrRestartHint(server, 'snapshot.inspect', { name }, { purpose: 'confirm a snapshot restore safely' }))
}

export async function confirmSnapshot(io: TransferIo, target: TransferTarget, name: string, options: { yes: boolean, action: string }) {
  const selection = !options.yes && io.interactive
    ? await target.inspectSnapshot(name)
    : undefined
  const timestamp = selection === undefined
    ? ''
    : ` (${selection.snapshot.createdAt})`
  if (!await confirm(io, `Replace ${target.destination} with snapshot ${name}${timestamp}? Connected clients are disconnected.`, options)) {
    return null
  }
  return selection === undefined
    ? {}
    : { expectedGeneration: selection.generation }
}

/** Resolves before prompting and binds the accepted operation to that destination. */
export async function withTransferTarget<T>(args: Record<string, unknown>, options: Pick<TransferCall<T>, 'requireData' | 'createHome'>, io: TransferIo, use: (target: TransferTarget) => Promise<T>): Promise<T> {
  const resolved = await resolveTarget(args, undefined, io.cwd)
  const level = logLevelSchema.safeParse(resolved.logLevel)
  const logger = createCliLogger({
    level: level.success ? level.data : 'info',
    tty: false,
    noColor: true,
    stdout: io.stderr,
    stderr: io.stderr,
  })
  const target: RunnerTarget = {
    ...resolved,
    offline: { ...resolved.offline, logger, requireData: options.requireData ?? false },
    createHome: options.createHome ?? false,
  }
  function onProgress(progress: Parameters<NonNullable<OperationOptions['onProgress']>>[0]) {
    io.stderr.write(`${progressLine(progress)}\n`)
  }
  return withServerOrOffline(target, {
    online: (server) => {
      async function call<T>(method: Method, params: unknown, schema: z.ZodType<T>, restartHint: boolean): Promise<T> {
        // Closing the control connection does not stop the server's work.
        const unsubscribe = io.onInterrupt(() => {
          io.stderr.write('interrupted; the server finishes the operation\n')
          io.exit(INTERRUPTED_EXIT_CODE)
        })
        const options: CallOptions = {
          onProgress,
          onLog: log => io.stderr.write(`  ${log.level}: ${log.message}\n`),
        }
        try {
          return schema.parse(restartHint
            ? await callOrRestartHint(server, method, params, options)
            : await server.call(method, params, options))
        }
        finally {
          unsubscribe()
        }
      }
      return use({
        destination: `${server.info.dataDir} (home ${server.info.homeDir}, port ${server.info.port})`,
        inspectSnapshot: name => inspectOnlineSnapshot(server, name),
        run: request => call(request.method, request.params, request.schema, false),
        runWithHint: request => call(request.method, request.params, request.schema, true),
        runSeed: request => call(request.method, request.params, request.schema, true),
      })
    },
    offline: (home) => {
      async function local<T>(work: (options: OperationOptions) => Promise<T>): Promise<T> {
        const controller = new AbortController()
        const unsubscribe = io.onInterrupt(() => controller.abort())
        try {
          return await work({ onProgress, signal: controller.signal })
        }
        finally {
          unsubscribe()
        }
      }
      return use({
        destination: `${home.dataDir} (offline home ${home.homeDir})`,
        inspectSnapshot: name => inspectSnapshot(home.homeDir, name),
        run: async request => local(async options => request.offline(await home.transfer(), options)),
        runWithHint: async request => local(async options => request.offline(await home.transfer(), options)),
        runSeed: async request => local(async options => request.offline(await home.seed(), options)),
      })
    },
  })
}

export function showTarget(io: TransferIo, destination: string) {
  io.stderr.write(`Target ${destination}\n`)
}

/** Runs a transfer without prompting. */
export function callTransfer<T>(args: Record<string, unknown>, call: TransferCall<T>, io: TransferIo = defaultTransferIo): Promise<T> {
  return withTransferTarget(args, call, io, (target) => {
    if (call.showDestination) {
      showTarget(io, target.destination)
    }
    return target.run(call)
  })
}
