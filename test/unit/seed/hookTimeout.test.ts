import { describe, expect, it } from 'vitest'
import { runHook } from '../../../src/seed/hookTimeout.ts'

function timeouts() {
  return process.getActiveResourcesInfo().filter(resource => resource === 'Timeout').length
}

describe('runHook', () => {
  it('ends a never-settling hook at once on abort and clears its deadline timer', async () => {
    const before = timeouts()
    const controller = new AbortController()
    const running = runHook({ hookTimeoutMs: 60_000 }, 'resolve', controller.signal, () => new Promise(() => {}))
    expect(timeouts()).toBe(before + 1)
    controller.abort()
    await expect(running).rejects.toMatchObject({ code: 'ABORTED' })
    expect(timeouts()).toBe(before)
  })

  it('refuses to start after an abort and times out a hook that never settles', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(runHook({}, 'apply', controller.signal, async () => 1)).rejects.toMatchObject({ code: 'ABORTED' })
    await expect(runHook({ hookTimeoutMs: 20 }, 'verify', new AbortController().signal, () => new Promise(() => {}))).rejects.toMatchObject({
      code: 'SEED_HOOK_TIMEOUT',
      details: { hook: 'verify', timeoutMs: 20 },
    })
  })

  it('aborts the signal it gives the hook at the deadline, with the timeout error', async () => {
    let given: AbortSignal | undefined
    await expect(runHook({ hookTimeoutMs: 20 }, 'refresh', new AbortController().signal, async (signal) => {
      given = signal
      await new Promise(() => {})
    })).rejects.toMatchObject({ code: 'SEED_HOOK_TIMEOUT' })
    expect(given?.aborted).toBe(true)
    expect(given?.reason).toMatchObject({
      code: 'SEED_HOOK_TIMEOUT',
      details: { hook: 'refresh' },
    })
  })

  it('fails with the timeout, not with the error a hook rejects with on abort', async () => {
    await expect(runHook({ hookTimeoutMs: 20 }, 'apply', new AbortController().signal, signal => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('hook aborted')))
    }))).rejects.toMatchObject({ code: 'SEED_HOOK_TIMEOUT' })
  })

  it('aborts the signal it gives the hook with the operation', async () => {
    const controller = new AbortController()
    let given: AbortSignal | undefined
    const running = runHook({}, 'apply', controller.signal, async (signal) => {
      given = signal
      await new Promise(() => {})
    })
    controller.abort()
    await expect(running).rejects.toMatchObject({ code: 'ABORTED' })
    expect(given?.aborted).toBe(true)
  })
})
