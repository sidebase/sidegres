import { execFileSync } from 'node:child_process'
import { mkdir, readFile, rm } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PG_MAJOR } from '../../../src/database/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { withTempInstance } from '../../../src/transfer/index.ts'
import { runUpgrade } from '../../../src/upgrade/index.ts'

const FIXTURE = fileURLToPath(new URL('../../fixtures/upgrade/pg17.tgz', import.meta.url))
const ROOT = fileURLToPath(new URL(`../../.tmp/upgrade-pg17-${process.pid}`, import.meta.url))
const NOW = new Date('2026-11-28T00:00:00.000Z')

describe('upgrade 17', {
  tags: ['network'],
}, () => {
  const homeDir = join(ROOT, '.sidegres')
  const dataDir = join(ROOT, 'data')

  beforeAll(async () => {
    await rm(ROOT, { recursive: true, force: true })
    await mkdir(dataDir, { recursive: true })
    execFileSync('tar', ['-xzf', FIXTURE, '-C', dataDir])
  })

  afterAll(async () => {
    await rm(ROOT, { recursive: true, force: true })
  })

  it('upgrades a Postgres 17 data directory with the WASM pg_dump', async () => {
    expect((await readFile(join(dataDir, 'PG_VERSION'), 'utf8')).trim()).toBe('17')
    const result = await runUpgrade({ homeDir, dataDir, pgMajor: PG_MAJOR }, {
      logger: silentLogger,
      now: () => NOW,
    })

    expect(result).toMatchObject({
      fromMajor: '17',
      toMajor: PG_MAJOR,
      source: { method: 'wasm', pglite: '0.4.6', tools: '0.3.6' },
      sourceTableCount: 2,
      sourceRowCount: 8,
      tableCount: 2,
      rowCount: 8,
    })
    expect((await readFile(join(result.backupDir, 'PG_VERSION'), 'utf8')).trim()).toBe('17')
    expect((await readFile(join(dataDir, 'PG_VERSION'), 'utf8')).trim()).toBe(PG_MAJOR)

    await withTempInstance({ dataDir }, async ({ pglite }) => {
      const notes = await pglite.query('SELECT n.id, a.name, a.mood::text AS mood, n.body FROM note n JOIN author a ON a.id = n.author_id ORDER BY n.id')
      expect(notes.rows).toEqual([
        {
          id: 100,
          name: 'Ada',
          mood: 'busy',
          body: 'first',
        },
        {
          id: 101,
          name: 'Ada',
          mood: 'busy',
          body: 'second',
        },
        {
          id: 102,
          name: 'Linus',
          mood: 'calm',
          body: null,
        },
        {
          id: 103,
          name: 'Grace',
          mood: 'away',
          body: 'it\'s quoted',
        },
        {
          id: 104,
          name: 'Grace',
          mood: 'away',
          body: 'last',
        },
      ])
      const enumValues = await pglite.query('SELECT unnest(enum_range(NULL::mood))::text AS value')
      expect(enumValues.rows).toEqual([
        { value: 'calm' },
        { value: 'busy' },
        { value: 'away' },
      ])
      const next = await pglite.query('SELECT nextval(\'ticket_seq\')::int AS ticket, nextval(\'author_id_seq\')::int AS author')
      expect(next.rows).toEqual([
        { ticket: 105, author: 4 },
      ])
    })
  })
})
