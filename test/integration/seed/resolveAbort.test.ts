import { afterAll, describe, expect, it } from 'vitest'
import { silentLogger } from '../../../src/logger.ts'
import { defineSeed } from '../../../src/seed/define.ts'
import { SeedService } from '../../../src/seed/SeedService.ts'
import { harness, HEAVY_TIMEOUT_MS, rejection, seedDirs } from './helpers.ts'

afterAll(() => seedDirs.cleanup())

describe('seedService resolver abort', () => {
  it('stops waiting for a resolver that ignores the abort', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
    })
    let entered = () => {}
    const resolving = new Promise<void>((resolve) => {
      entered = resolve
    })
    const seed = new SeedService({
      transfer: target.transfer,
      definition: defineSeed({
        label: 'acme/app-testdata',
        resolve: () => {
          entered()
          return new Promise(() => {})
        },
        apply: async () => {},
      }),
      logger: silentLogger,
      configDir: target.configDir,
    })
    try {
      const controller = new AbortController()
      const run = rejection(seed.run({ confirm: true, signal: controller.signal }))
      await resolving
      controller.abort()
      expect((await run).code).toBe('ABORTED')
    }
    finally {
      await seed.close()
      await target.close()
    }
  })

  it('stops waiting for an async params validator that ignores the abort', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
    })
    let entered = () => {}
    const validating = new Promise<void>((resolve) => {
      entered = resolve
    })
    const seed = new SeedService({
      transfer: target.transfer,
      definition: defineSeed({
        label: 'acme/app-testdata',
        params: {
          '~standard': {
            version: 1,
            vendor: 'test',
            validate: () => {
              entered()
              return new Promise(() => {})
            },
          },
        },
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async () => {},
      }),
      logger: silentLogger,
      configDir: target.configDir,
    })
    try {
      const controller = new AbortController()
      const run = rejection(seed.run({ confirm: true, signal: controller.signal }))
      await validating
      controller.abort()
      expect((await run).code).toBe('ABORTED')
    }
    finally {
      await seed.close()
      await target.close()
    }
  })
})
