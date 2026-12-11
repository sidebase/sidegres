import type { DumpWorkerOutput } from './dumpWorkerClient.ts'
import process from 'node:process'
import { hasManagedExtensionPolicy, removeManagedExtensionPolicy } from '../../database/index.ts'
import { SidegresError } from '../../errors.ts'
import { withTempInstance } from '../tempInstance.ts'
import { dumpWorkerInput } from './dumpWorkerClient.ts'
import { runPgDump } from './pgDumpRunner.ts'

async function dump(message: unknown): Promise<DumpWorkerOutput> {
  const input = dumpWorkerInput.parse(message)
  return withTempInstance({
    loadDataDir: new Blob([input.archive]),
    extensions: input.extensions,
  }, async ({ pglite }) => {
    if (input.stripPolicy && await hasManagedExtensionPolicy(pglite)) {
      await removeManagedExtensionPolicy(pglite)
    }
    const file = await runPgDump(pglite, input.args)
    return { ok: true, dump: await file.arrayBuffer() }
  })
}

function failure(error: unknown): DumpWorkerOutput {
  return {
    ok: false,
    code: error instanceof SidegresError
      ? error.code
      : 'INTERNAL_ERROR',
    message: error instanceof Error
      ? error.message
      : String(error),
    stack: error instanceof Error
      ? error.stack
      : undefined,
  }
}

function reply(result: DumpWorkerOutput) {
  if (process.send === undefined) {
    throw new SidegresError('INTERNAL_ERROR', 'dumpWorker must run as a child process with an IPC channel')
  }
  process.send(result, undefined, undefined, () => process.disconnect())
}

// The parent went away: nobody wants the dump anymore.
process.once('disconnect', () => process.exit(0))
process.once('message', (message: unknown) => {
  dump(message).then(reply, error => reply(failure(error)))
})
