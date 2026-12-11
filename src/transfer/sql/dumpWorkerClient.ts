import type { Logger } from '../../logger.ts'
import type { OperationContext } from '../TransferService.ts'
import { fork } from 'node:child_process'
import { join } from 'pathe'
import { z } from 'zod'
import { SidegresError } from '../../errors.ts'
import { packageLayout } from '../../packageLayout.ts'

export const dumpWorkerInput = z.object({
  /** `dumpDataDir('gzip')` of the live instance. */
  archive: z.instanceof(ArrayBuffer),
  extensions: z.array(z.string()).readonly(),
  args: z.array(z.string()),
  stripPolicy: z.boolean(),
})

export type DumpWorkerInput = z.infer<typeof dumpWorkerInput>

export const dumpWorkerOutput = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    dump: z.instanceof(ArrayBuffer),
  }),
  z.object({
    ok: z.literal(false),
    code: z.string(),
    message: z.string(),
    stack: z.string().optional(),
  }),
])

export type DumpWorkerOutput = z.infer<typeof dumpWorkerOutput>

/** `src/transfer/sql/dumpWorker.ts` or, built, `dist/transfer/sql/dumpWorker.mjs` (a tsdown entry). */
export function dumpWorkerScript(moduleUrl?: string) {
  const { root, mode } = packageLayout(moduleUrl)
  return mode === 'src'
    ? join(root, 'src', 'transfer', 'sql', 'dumpWorker.ts')
    : join(root, 'dist', 'transfer', 'sql', 'dumpWorker.mjs')
}

const STDERR_TAIL = 4096

/**
 * Runs pg_dump on a copy of the data directory in a child process, so the event loop stays free and an abort can stop it.
 * A process, not a worker thread: every thread gets its own glibc malloc arena, which keeps the freed WASM-side buffers, so
 * each export grew the server's RSS by hundreds of MB. A process returns all of it on exit.
 * `input.archive` is detached (zero length) here afterwards.
 */
export function dumpInWorker(input: DumpWorkerInput, context: OperationContext, logger: Logger, script: string = dumpWorkerScript()): Promise<ArrayBuffer> {
  context.checkAborted()
  const { promise, resolve, reject } = Promise.withResolvers<ArrayBuffer>()
  const child = fork(script, [], {
    execArgv: [],
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    windowsHide: true,
  })
  let stderr = ''
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_TAIL)
  })
  function onAbort() {
    child.kill('SIGKILL')
  }
  context.signal.addEventListener('abort', onAbort, { once: true })
  child.once('message', (message: unknown) => {
    const parsed = dumpWorkerOutput.safeParse(message)
    if (!parsed.success) {
      reject(new SidegresError('INTERNAL_ERROR', 'The pg_dump worker sent an invalid message', { cause: parsed.error }))
    }
    else if (parsed.data.ok) {
      resolve(parsed.data.dump)
    }
    else {
      if (parsed.data.stack !== undefined) {
        logger.debug(`pg_dump worker failed: ${parsed.data.stack}`)
      }
      reject(new SidegresError(parsed.data.code, parsed.data.message))
    }
  })
  child.once('error', (error) => {
    child.kill('SIGKILL')
    reject(error)
  })
  child.once('exit', (code, signal) => {
    context.signal.removeEventListener('abort', onAbort)
    try {
      context.checkAborted()
      if (stderr !== '') {
        logger.debug(`pg_dump worker stderr: ${stderr}`)
      }
      reject(new SidegresError('INTERNAL_ERROR', `The pg_dump worker exited with ${signal ?? `code ${code}`} before it sent the dump`, {
        details: stderr === ''
          ? undefined
          : { stderr },
      }))
    }
    catch (error) {
      reject(error)
    }
  })
  child.send(input, (error) => {
    if (error) {
      child.kill('SIGKILL')
      reject(new SidegresError('INTERNAL_ERROR', 'Could not send the data directory to the pg_dump worker', { cause: error }))
    }
  })
  // `send` serialized a copy: detach the caller's archive so it is freed during the dump.
  input.archive.transfer(0)
  return promise
}
