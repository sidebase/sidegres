import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, readFile, rm } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { join } from 'pathe'
import pg from 'pg'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PG_MAJOR } from '../../../src/database/index.ts'
import { createServer, SidegresError } from '../../../src/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { withTempInstance } from '../../../src/transfer/index.ts'
import { runUpgrade } from '../../../src/upgrade/index.ts'

const ROOT = fileURLToPath(new URL('../../.tmp/upgrade16', import.meta.url))
const FIXTURE = fileURLToPath(new URL('../../fixtures/upgrade/pg16.tgz', import.meta.url))
const HAS_PG_DUMP = spawnSync('pg_dump', ['--version']).status === 0

let caseDir: string

beforeEach(async (context) => {
  caseDir = join(ROOT, `${process.pid}-${context.task.id}`)
  await rm(caseDir, { recursive: true, force: true })
  await mkdir(caseDir, { recursive: true })
})

afterEach(async () => {
  await rm(caseDir, { recursive: true, force: true })
})

describe.skipIf(!HAS_PG_DUMP)('upgrade 16', {
  tags: ['network'],
}, () => {
  it('dumps a Postgres 16 directory through the old PGlite and restores it', async () => {
    const homeDir = join(caseDir, '.sidegres')
    const dataDir = join(homeDir, 'data')
    await mkdir(dataDir, { recursive: true })
    execFileSync('tar', ['-xzf', FIXTURE, '-C', dataDir])

    const result = await runUpgrade({ homeDir, dataDir, pgMajor: PG_MAJOR }, { logger: silentLogger })

    expect(result).toMatchObject({
      fromMajor: '16',
      toMajor: PG_MAJOR,
      source: { method: 'server', pglite: '0.2.13', tools: null },
      tableCount: 2,
      rowCount: 8,
    })
    expect((await readFile(join(dataDir, 'PG_VERSION'), 'utf8')).trim()).toBe(PG_MAJOR)
    expect((await readFile(join(result.backupDir, 'PG_VERSION'), 'utf8')).trim()).toBe('16')

    await withTempInstance({ dataDir }, async ({ pglite }) => {
      const notes = await pglite.query<{ id: number, name: string, mood: string, body: string | null }>(
        'SELECT n.id, a.name, a.mood::text AS mood, n.body FROM note n JOIN author a ON a.id = n.author_id ORDER BY n.id',
      )
      expect(notes.rows.map(row => [row.id, row.name, row.mood, row.body])).toEqual([
        [100, 'Ada', 'busy', 'first'],
        [101, 'Ada', 'busy', 'second'],
        [102, 'Linus', 'calm', null],
        [103, 'Grace', 'away', 'it\'s quoted'],
        [104, 'Grace', 'away', 'last'],
      ])
      const author = await pglite.query<{ id: number }>('INSERT INTO author (name) VALUES (\'New\') RETURNING id')
      expect(author.rows[0]?.id).toBe(4)
      const note = await pglite.query<{ id: number }>('INSERT INTO note (author_id) VALUES (4) RETURNING id')
      expect(note.rows[0]?.id).toBe(105)
      await expect(pglite.query('INSERT INTO note (author_id) VALUES (99)')).rejects.toThrow(/foreign key/)
    })
  })
})

describe('createServer pglite option', () => {
  it('rejects extensions together with an injected engine', async () => {
    await expect(createServer({
      dataDir: join(caseDir, 'data'),
      dir: join(caseDir, 'home'),
      extensions: ['pg_trgm'],
      async pglite() {
        throw new Error('not opened')
      },
    })).rejects.toMatchObject({ code: 'USAGE' })
  })

  it('serves an injected engine, without WAL flush or transfers', async () => {
    const dataDir = join(caseDir, 'data')
    const opened: string[] = []
    const server = await createServer({
      dataDir,
      dir: join(caseDir, 'home'),
      port: 0,
      hosts: ['127.0.0.1'],
      prisma: { shadowDatabase: false },
      async pglite(dir) {
        opened.push(dir)
        const pglite = new PGlite({ dataDir: dir })
        await pglite.waitReady
        return pglite
      },
    })
    try {
      expect(opened).toEqual([dataDir])
      const client = new pg.Client({ connectionString: server.url })
      await client.connect()
      try {
        await client.query('CREATE TABLE t (id int)')
        await client.query('INSERT INTO t VALUES (1), (2)')
        expect((await client.query('SELECT count(*)::int AS n FROM t')).rows).toEqual([
          { n: 2 },
        ])
      }
      finally {
        await client.end()
      }
      await expect(server.transfer.export({
        format: 'sql',
        file: join(caseDir, 'out.sql'),
      })).rejects.toBeInstanceOf(SidegresError)
    }
    finally {
      await server.close()
    }
  })
})
