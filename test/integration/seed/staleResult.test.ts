import { afterAll, describe, expect, it } from 'vitest'
import { defineSeed } from '../../../src/seed/define.ts'
import { seedStatusSchema } from '../../../src/seed/schemas.ts'
import { harness, HEAVY_TIMEOUT_MS, seedDirs } from './helpers.ts'

afterAll(() => seedDirs.cleanup())

describe('seed isStale result', () => {
  it('a non-boolean result does not break status', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    // Like a JavaScript config: the declared type is not enforced.
    const result: boolean = JSON.parse('"yes"')
    const target = await harness({
      definition: () => defineSeed({
        label: 'acme/app-testdata',
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async (ctx) => {
          await ctx.db.exec('CREATE TABLE demo_items (id int)')
        },
        isStale: async () => result,
      }),
    })
    try {
      await target.service.run()
      const status = await target.service.status()
      expect(seedStatusSchema.parse(status).stale).toBeNull()
      const controller = new AbortController()
      controller.abort()
      await expect(target.service.status({ signal: controller.signal })).rejects.toMatchObject({ code: 'ABORTED' })
    }
    finally {
      await target.close()
    }
  })
})
