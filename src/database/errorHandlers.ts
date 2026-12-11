/** Postgres's error handler pointers (`PG_exception_stack`, `error_context_stack`) as they were before a message. */
export interface ErrorHandlers {
  exceptionStack: number
  contextStack: number
}

/** Per PGlite module: the exception its last main loop step threw, which PGlite swallows. */
const lastThrown = new WeakMap<object, { error: unknown }>()

function moduleOf(pglite: object) {
  const mod: unknown = Reflect.get(pglite, 'mod')
  return typeof mod === 'object' && mod !== null
    ? mod
    : null
}

/** Wraps PGlite's main loop step once, to see what it threw: PGlite catches it and only restores the stack. */
function watchThrown(mod: object) {
  const seen = lastThrown.get(mod)
  if (seen !== undefined)
    return seen
  const record: { error: unknown } = { error: null }
  lastThrown.set(mod, record)
  const step: unknown = Reflect.get(mod, '_PostgresMainLoopOnce')
  if (typeof step === 'function') {
    Reflect.set(mod, '_PostgresMainLoopOnce', (...args: unknown[]): unknown => {
      try {
        return Reflect.apply(step, mod, args)
      }
      catch (error) {
        record.error = error
        throw error
      }
    })
  }
  return record
}

/** Addresses of both pointers in PGlite's WASM memory, read fresh: the memory buffer is replaced when it grows. */
function locate(mod: object) {
  const heap: unknown = Reflect.get(mod, 'HEAPU8')
  const exceptionStack: unknown = Reflect.get(mod, '_PG_exception_stack')
  const contextStack: unknown = Reflect.get(mod, '_error_context_stack')
  if (!(heap instanceof Uint8Array) || typeof exceptionStack !== 'number' || typeof contextStack !== 'number')
    return null
  return {
    view: new DataView(heap.buffer, heap.byteOffset, heap.byteLength),
    exceptionStack,
    contextStack,
  }
}

/** Before a message: forgets the last thrown exception and reads both pointers; `null` if PGlite does not expose them. */
export function readErrorHandlers(pglite: object): ErrorHandlers | null {
  const mod = moduleOf(pglite)
  if (mod === null)
    return null
  watchThrown(mod).error = null
  const at = locate(mod)
  return at === null
    ? null
    : {
        exceptionStack: at.view.getUint32(at.exceptionStack, true),
        contextStack: at.view.getUint32(at.contextStack, true),
      }
}

/**
 * Puts both pointers back if the message ran out of stack (a `RangeError` inside WASM). The overflow skips every
 * `PG_FINALLY`: a hook that wrapped the call in `PG_TRY` (pg_stat_statements' planner hook) leaves `PG_exception_stack`
 * on its dead frame, and the next error would jump there. Other exceptions (an exit inside PGlite) are left alone.
 * Whether it was a stack overflow.
 */
export function restoreAfterStackOverflow(pglite: object, handlers: ErrorHandlers) {
  const mod = moduleOf(pglite)
  const at = mod === null
    ? null
    : locate(mod)
  if (mod === null || at === null || !(watchThrown(mod).error instanceof RangeError))
    return false
  at.view.setUint32(at.exceptionStack, handlers.exceptionStack, true)
  at.view.setUint32(at.contextStack, handlers.contextStack, true)
  return true
}
