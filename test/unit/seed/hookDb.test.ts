import type { SeedDb } from '../../../src/seed/define.ts'
import { describe, expect, it } from 'vitest'
import { withHookDb } from '../../../src/seed/sql.ts'

const db: SeedDb = {
  url: null,
  import: async () => {},
  exec: async () => {},
  query: async () => [],
}

describe('withHookDb', () => {
  it('settles only after the handle closed, also when the hook failed', async () => {
    for (const fail of [false, true]) {
      let release = () => {}
      const drained = new Promise<void>((resolve) => {
        release = resolve
      })
      let closed = false
      const events: string[] = []
      const result = withHookDb(() => ({
        db,
        close: async () => {
          closed = true
          await drained
        },
      }), async (hookDb) => {
        expect(hookDb).toBe(db)
        if (fail)
          throw new Error('hook failed')
        return 'value'
      }).then(value => events.push(`resolved ${value}`), (error: unknown) => events.push(String(error)))
      await expect.poll(() => closed).toBe(true)
      expect(events).toEqual([])
      release()
      await result
      expect(events).toEqual([
        fail
          ? 'Error: hook failed'
          : 'resolved value',
      ])
    }
  })

  it('stops waiting for a hook that ignores the abort, closes the handle and throws the context error', async () => {
    const controller = new AbortController()
    let closed = false
    const context = {
      signal: controller.signal,
      checkAborted: () => {
        if (controller.signal.aborted)
          throw new Error('aborted by context')
      },
    }
    const result = withHookDb(() => ({
      db,
      close: async () => {
        closed = true
      },
    }), () => new Promise<never>(() => {}), context)
    controller.abort()
    await expect(result).rejects.toThrow('aborted by context')
    expect(closed).toBe(true)
  })

  it('keeps waiting for a hook without a context', async () => {
    let settle = (_value: string) => {}
    const result = withHookDb(() => ({
      db,
      close: async () => {},
    }), () => new Promise<string>((resolve) => {
      settle = resolve
    }))
    settle('done')
    await expect(result).resolves.toBe('done')
  })
})
