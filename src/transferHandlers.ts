import type { z } from 'zod'
import type { ControlHandlers, HandlerContext } from './control/index.ts'
import type { OperationOptions, TransferService } from './transfer/index.ts'
import { SidegresError } from './errors.ts'
import {
  captureStartParamsSchema,
  captureStopParamsSchema,
  exportParamsSchema,
  importParamsSchema,
  importWithSettingsParamsSchema,
  resetParamsSchema,
  snapshotNameParamsSchema,
  snapshotRestoreParamsSchema,
  snapshotSaveParamsSchema,
} from './transfer/index.ts'

/** `CONTROL_INVALID` naming the first issue; shared by the control handler modules. */
export function parse<T>(schema: z.ZodType<T>, method: string, params: unknown): T {
  const result = schema.safeParse(params)
  if (!result.success) {
    const issue = result.error.issues[0]
    throw new SidegresError('CONTROL_INVALID', `Invalid parameters for ${method}: ${issue
      ? `${issue.path.join('.') || 'params'}: ${issue.message}`
      : 'invalid'}`)
  }
  return result.data
}

/** Progress goes back as control events; the request's signal aborts the operation when the control server closes. */
export function operation(context: HandlerContext): OperationOptions {
  return {
    onProgress: progress => context.progress(progress.phase, progress.done, progress.total, progress.detail),
    signal: context.signal,
  }
}

/**
 * Like `operation`, and a client that disconnects (Ctrl+C) cancels the operation while it still waits for the lock the
 * first time, so it does not run later unasked. Seeds keep `operation`: they finish once started.
 */
export function transferOperation(context: HandlerContext): OperationOptions {
  return {
    ...operation(context),
    lockWaitSignal: context.disconnected,
  }
}

/** Control methods backed by the transfer service (`export`, `import`, `snapshot.*`, `capture.*`, `reset`). */
export function transferHandlers(transfer: TransferService): ControlHandlers {
  return {
    'export': (params, context) => transfer.export({
      ...parse(exportParamsSchema, 'export', params),
      ...transferOperation(context),
    }),
    'import': (params, context) => transfer.import({
      ...parse(importParamsSchema, 'import', params),
      ...transferOperation(context),
    }),
    'importWithSettings': (params, context) => transfer.import({
      ...parse(importWithSettingsParamsSchema, 'importWithSettings', params),
      ...transferOperation(context),
    }),
    'snapshot.save': (params, context) => {
      const { name, force } = parse(snapshotSaveParamsSchema, 'snapshot.save', params)
      return transfer.snapshotSave(name, {
        ...transferOperation(context),
        ...(force === undefined
          ? {}
          : { force }),
      })
    },
    'snapshot.list': () => transfer.snapshotList(),
    'snapshot.inspect': params => transfer.snapshotInspect(parse(snapshotNameParamsSchema, 'snapshot.inspect', params).name),
    'snapshot.restore': (params, context) => {
      const { name, ...options } = parse(snapshotRestoreParamsSchema, 'snapshot.restore', params)
      return transfer.snapshotRestore(name, {
        ...transferOperation(context),
        ...options,
      })
    },
    'snapshot.delete': async (params, context) => {
      const { name } = parse(snapshotNameParamsSchema, 'snapshot.delete', params)
      await transfer.snapshotDelete(name, transferOperation(context))
      return { deleted: name }
    },
    'capture.start': (params, context) => transfer.captureStart({
      ...parse(captureStartParamsSchema, 'capture.start', params ?? {}),
      ...transferOperation(context),
    }),
    'capture.stop': (params, context) => transfer.captureStop({
      ...parse(captureStopParamsSchema, 'capture.stop', params ?? {}),
      ...transferOperation(context),
    }),
    'capture.status': () => transfer.captureStatus(),
    'reset': (params, context) => transfer.reset({
      ...parse(resetParamsSchema, 'reset', params ?? {}),
      ...transferOperation(context),
    }),
  }
}
