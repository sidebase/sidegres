import { afterAll, describe, expect, it, vi } from 'vitest'
import { harness, HEAVY_TIMEOUT_MS, rejection, seedDirs } from './helpers.ts'

afterAll(() => seedDirs.cleanup())

function pendingConfirm() {
  const signals: AbortSignal[] = []
  return {
    signals,
    confirm: (_info: unknown, signal: AbortSignal) => {
      signals.push(signal)
      return new Promise<boolean>(() => {})
    },
  }
}

describe('seed confirmation cancellation', () => {
  it('aborts a pending confirmation with the operation signal', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const pending = pendingConfirm()
    const target = await harness({ initial: 'CREATE TABLE client_work (id int)', confirm: pending.confirm })
    try {
      const controller = new AbortController()
      const run = rejection(target.service.run({ signal: controller.signal }))
      await vi.waitFor(() => expect(pending.signals).toHaveLength(1), { timeout: 30_000 })
      controller.abort()
      expect((await run).code).toBe('ABORTED')
      expect(pending.signals[0]?.aborted).toBe(true)
      expect(await target.query('SELECT id FROM client_work')).toEqual([])
    }
    finally {
      await target.close()
    }
  })

  it('closing the transfer service ends a pending confirmation', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const pending = pendingConfirm()
    const target = await harness({ initial: 'CREATE TABLE client_work (id int)', confirm: pending.confirm })
    const run = rejection(target.service.run())
    await vi.waitFor(() => expect(pending.signals).toHaveLength(1), { timeout: 30_000 })
    await target.close()
    expect((await run).code).toBe('ABORTED')
    expect(pending.signals[0]?.aborted).toBe(true)
  })
})
