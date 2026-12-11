import { z } from 'zod'

export const CONTROL_VERSION = 3
/** Upper bound for one request line; requests carry paths and small options only. */
export const MAX_REQUEST_BYTES = 1024 * 1024

export const SEED_METHODS = [
  'seed.run',
  'seed.refresh',
  'seed.reset',
  'seed.undo',
  'seed.verify',
  'seed.status',
  'seed.prune',
] as const

export const METHODS = [
  'status',
  'shutdown',
  'export',
  'import',
  'importWithSettings',
  'snapshot.save',
  'snapshot.list',
  'snapshot.inspect',
  'snapshot.restore',
  'snapshot.delete',
  'capture.start',
  'capture.stop',
  'capture.status',
  'reset',
  ...SEED_METHODS,
] as const

export const methodSchema = z.enum(METHODS)
export type Method = z.infer<typeof methodSchema>

/** Only `v` is checked first, so a client of another version gets `CONTROL_VERSION` rather than a shape error. */
export const versionProbeSchema = z.looseObject({
  v: z.unknown(),
})

export const requestSchema = z.object({
  v: z.literal(CONTROL_VERSION),
  method: methodSchema,
  params: z.unknown(),
  instanceId: z.uuid().optional(),
})
export type ControlRequest = z.infer<typeof requestSchema>

export const progressEventSchema = z.object({
  event: z.literal('progress'),
  phase: z.string(),
  done: z.number().optional(),
  total: z.number().optional(),
  detail: z.string().optional(),
})
export const logEventSchema = z.object({
  event: z.literal('log'),
  level: z.enum(['info', 'warn']),
  message: z.string(),
})
export const resultEventSchema = z.object({
  event: z.literal('result'),
  data: z.unknown(),
})
export const errorEventSchema = z.object({
  event: z.literal('error'),
  code: z.string(),
  message: z.string(),
  details: z.unknown().optional(),
})

export const eventSchema = z.discriminatedUnion('event', [
  progressEventSchema,
  logEventSchema,
  resultEventSchema,
  errorEventSchema,
])
export type ControlEvent = z.infer<typeof eventSchema>
export type ProgressEvent = z.infer<typeof progressEventSchema>
export type LogEvent = z.infer<typeof logEventSchema>

export function encodeLine(value: ControlRequest | ControlEvent) {
  return `${JSON.stringify(value)}\n`
}

/** Windows named pipes are not files: no unlink, no chmod. */
export function isNamedPipe(path: string) {
  return path.startsWith('\\\\.\\pipe\\') || path.startsWith('\\\\?\\pipe\\')
}
