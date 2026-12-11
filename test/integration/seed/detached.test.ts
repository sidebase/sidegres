import type { TransferService } from '../../../src/transfer/index.ts'
import type { Harness } from './helpers.ts'
import { writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { afterAll, describe, expect, it } from 'vitest'
import { renderSeedStatus } from '../../../src/cli/ui/seed.ts'
import { seedStateLines } from '../../../src/cli/ui/seedMenu.ts'
import { silentLogger } from '../../../src/logger.ts'
import { defineSeed } from '../../../src/seed/define.ts'
import { readSeedState } from '../../../src/seed/state.ts'
import { harness, HEAVY_TIMEOUT_MS, rejection, seedDirs } from './helpers.ts'

afterAll(() => seedDirs.cleanup())

async function seeded(): Promise<Harness> {
  return harness({
    definition: () => defineSeed({
      label: 'acme/app-testdata',
      resolve: async () => ({ dir: '.', version: 'v1' }),
      apply: async (ctx) => {
        await ctx.db.exec(`CREATE TABLE demo_items (day text); INSERT INTO demo_items VALUES ('seeded')`)
      },
      refresh: async (ctx) => {
        await ctx.db.exec(`UPDATE demo_items SET day = 'refreshed'`)
      },
      isStale: async () => true,
      verify: async () => [
        { id: 'items', title: 'items exist', ok: true },
      ],
      verifyOnSeed: false,
    }),
  })
}

async function live(target: Harness): Promise<boolean | undefined> {
  return (await readSeedState(target.homeDir, silentLogger))?.live
}

describe('seed provenance after a replacement outside the seed', () => {
  it('detaches on import --replace: no auto refresh, refresh and verify refused, reset attaches again', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await seeded()
    try {
      await target.service.run()
      const file = join(target.root, 'other.sql')
      await writeFile(file, `CREATE TABLE other_data (marker text); INSERT INTO other_data VALUES ('kept');\n`)
      await target.transfer.import({ file, mode: 'replace' })
      expect(await live(target)).toBe(false)

      const startup = await target.service.startup({ auto: 'refresh' })
      expect(startup).toMatchObject({
        action: 'hint',
        message: expect.stringContaining('replaced outside the seed'),
      })
      expect(await target.query('SELECT marker FROM other_data')).toEqual([
        { marker: 'kept' },
      ])

      for (const operation of [
        () => target.service.refresh(),
        () => target.service.verify(),
      ]) {
        const error = await rejection(operation())
        expect(error.code).toBe('SEED_NOT_SEEDED')
        expect(error.message).toContain('run sidegres seed or sidegres seed reset')
      }
      const summary = await target.service.summary()
      expect(summary).toMatchObject({
        detached: true,
        canRefresh: false,
        canVerify: false,
        canReset: true,
      })
      expect(seedStateLines(summary)).toContain('not seeded (data replaced)')
      expect(renderSeedStatus(await target.service.status())).toContain('  not seeded (data replaced)')

      await target.service.reset()
      expect(await live(target)).toBe(true)
      expect(await target.query('SELECT day FROM demo_items')).toEqual([
        { day: 'refreshed' },
      ])
      await target.service.refresh()
    }
    finally {
      await target.close()
    }
  })

  it('detaches on every other replacement path', { timeout: HEAVY_TIMEOUT_MS * 2 }, async () => {
    const target = await seeded()
    try {
      await target.service.run()
      const archive = join(target.root, 'seeded.tgz')
      await target.transfer.export({ file: archive, format: 'tgz' })
      await target.transfer.snapshotSave('manual', { force: true })
      const paths: Record<string, (transfer: TransferService) => Promise<unknown>> = {
        'import .tgz': transfer => transfer.import({ file: archive, mode: 'replace' }),
        'snapshot restore': transfer => transfer.snapshotRestore('manual'),
        'reset --to': transfer => transfer.reset({ to: 'manual' }),
        'reset': transfer => transfer.reset(),
      }
      const detachedBy: string[] = []
      for (const [name, replace] of Object.entries(paths)) {
        await target.service.reset()
        expect(await live(target)).toBe(true)
        await replace(target.transfer)
        if (await live(target) === false)
          detachedBy.push(name)
      }
      expect(detachedBy).toEqual(Object.keys(paths))
    }
    finally {
      await target.close()
    }
  })
})
