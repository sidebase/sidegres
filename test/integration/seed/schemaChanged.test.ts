import { readFile, writeFile } from 'node:fs/promises'
import pg from 'pg'
import { afterAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { formatError } from '../../../src/cli/exitCodes.ts'
import { seedResultBlock } from '../../../src/cli/tui/result.ts'
import { renderSeedResult } from '../../../src/cli/ui/seed.ts'
import { seedStateFile } from '../../../src/home/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { localDir } from '../../../src/seed/adapters/localDir.ts'
import { defineSeed } from '../../../src/seed/define.ts'
import { readSeedState } from '../../../src/seed/state.ts'
import { harness, HEAVY_TIMEOUT_MS, rejection, seedDirs } from './helpers.ts'

afterAll(() => seedDirs.cleanup())

async function onWire(url: string, sql: string) {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    await client.query(sql)
  }
  finally {
    await client.end()
  }
}

/** The fixture's refresh.sql and verify.sql read `demo.meta.value`. */
function seedWithAfter(sql: string) {
  return harness({
    definition: seedOptions => localDir('./testdata', {
      ...seedOptions,
      after: ctx => onWire(ctx.url, sql),
    }),
  })
}

describe('seed: release SQL on a schema `after` changed', () => {
  it('notes the change on the seed, then refresh and verify fail with SEED_SCHEMA_CHANGED and keep the data', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await seedWithAfter('ALTER TABLE demo.meta RENAME COLUMN value TO val')
    try {
      const result = await target.service.run()
      expect(result.afterChangedSchema).toBe(true)
      expect(seedResultBlock(result).details).toContainEqual({ label: 'after', value: 'changed the schema (refresh/verify of this release may fail)', style: 'dim' })
      expect(renderSeedResult(result)).toContain('  after       changed the schema (refresh/verify of this release may fail)')
      expect(await readSeedState(target.homeDir, silentLogger)).toMatchObject({ afterChangedSchema: true })
      const before = await target.query(`SELECT val FROM demo.meta WHERE key = 'anchor_date'`)

      const refresh = await rejection(target.service.refresh({
        params: { 'demo.target_date': '2026-06-10' },
      }))
      expect(refresh.code).toBe('SEED_SCHEMA_CHANGED')
      expect(refresh.details).toEqual({ phase: 'refresh' })
      expect(refresh.message).toMatch(/^Seed refresh failed: Statement 2 \(line 3\) failed: column "value" does not exist\n[\s\S]*\. The data is unchanged\. The release is older than your migrations: `after` changed the schema the release's SQL expects\. Use a newer release\.$/)
      const refreshLines = formatError(refresh).lines.join('\n')
      expect(refreshLines).toContain('\n  the live data is unchanged; seed a newer release that matches your migrations')
      expect(refreshLines).not.toMatch(/seed again|sidegres seed refresh/)
      expect(formatError(refresh).exitCode).toBe(20)
      expect(await target.query(`SELECT val FROM demo.meta WHERE key = 'anchor_date'`)).toEqual(before)

      const verify = await rejection(target.service.verify())
      expect(verify.code).toBe('SEED_SCHEMA_CHANGED')
      expect(verify.details).toEqual({ phase: 'verify' })
      expect(verify.message).toMatch(/^Seed verify failed: [^\n]*column "value" does not exist[\s\S]*The release is older than your migrations/)
    }
    finally {
      await target.close()
    }
  })

  it('keeps SEED_FAILED for a seed state from before the field (unknown whether `after` changed the schema)', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await seedWithAfter('ALTER TABLE demo.meta RENAME COLUMN value TO val')
    try {
      await target.service.run()
      const file = seedStateFile(target.homeDir)
      const { afterChangedSchema, ...older } = z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(file, 'utf8')))
      expect(afterChangedSchema).toBe(true)
      await writeFile(file, `${JSON.stringify(older, null, 2)}\n`)
      const refresh = await rejection(target.service.refresh())
      expect(refresh.code).toBe('SEED_FAILED')
      expect(refresh.details).toEqual({ phase: 'refresh' })
      const verify = await rejection(target.service.verify())
      expect(verify.code).toBe('SEED_FAILED')
    }
    finally {
      await target.close()
    }
  })

  it('keeps SEED_FAILED when `after` left the schema as it was', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await seedWithAfter(`UPDATE demo.item SET due = due`)
    try {
      const result = await target.service.run()
      expect(result.afterChangedSchema).toBe(false)
      expect(seedResultBlock(result).details.map(row => row.value)).not.toContain('changed the schema (refresh/verify of this release may fail)')
      expect(await readSeedState(target.homeDir, silentLogger)).toMatchObject({ afterChangedSchema: false })
      // A migration outside `after`: the seed cannot tell it from a broken release.
      await target.exec('ALTER TABLE demo.meta RENAME COLUMN value TO val')
      const refresh = await rejection(target.service.refresh())
      expect(refresh.code).toBe('SEED_FAILED')
      expect(refresh.message).toMatch(/^Seed refresh failed: Statement 2 \(line 3\) failed: column "value" does not exist\n[\s\S]*\. The data is unchanged\.$/)
      const verify = await rejection(target.service.verify())
      expect(verify.code).toBe('SEED_FAILED')
      expect(verify.details).toEqual({ phase: 'verify' })
    }
    finally {
      await target.close()
    }
  })

  it('says @seed was restored when the refresh after a reset fails on the changed schema', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    let stale = false
    const target = await harness({
      definition: () => defineSeed({
        label: 'acme/app-testdata',
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async (ctx) => {
          await ctx.db.exec(`CREATE TABLE demo_items (day text); INSERT INTO demo_items VALUES ('seeded')`)
        },
        after: ctx => onWire(ctx.url, 'ALTER TABLE demo_items RENAME COLUMN day TO due_day'),
        isStale: async () => stale,
        refresh: async (ctx) => {
          await ctx.db.exec(`UPDATE demo_items SET day = 'refreshed'`)
        },
      }),
    })
    try {
      await target.service.run()
      await target.exec(`UPDATE demo_items SET due_day = 'changed'`)
      stale = true
      const error = await rejection(target.service.reset())
      expect(error.code).toBe('SEED_SCHEMA_CHANGED')
      expect(error.details).toEqual({ phase: 'reset-refresh', restored: true })
      expect(error.message).toBe('@seed was restored; the follow-up refresh failed (data is @seed without refresh): column "day" of relation "demo_items" does not exist. The release is older than your migrations: `after` changed the schema the release\'s SQL expects. Use a newer release.')
      expect(formatError(error).lines.join('\n')).toContain('\n  the data is @seed without refresh; seed a newer release that matches your migrations')
      expect(await target.query('SELECT due_day FROM demo_items')).toEqual([
        { due_day: 'seeded' },
      ])
    }
    finally {
      await target.close()
    }
  })
})
