import type { CreateServerOptions, InternalSidegresServer } from '../../../src/createServer.ts'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { hasManagedExtensionPolicy } from '../../../src/database/index.ts'
import { openOffline } from '../../../src/offline.ts'
import { withTempInstance } from '../../../src/transfer/index.ts'
import { startTestServer } from '../../helpers/server.ts'
import { tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('transfer-extension')
const servers: InternalSidegresServer[] = []

afterEach(() => Promise.all(servers.splice(0).map(server => server.close())))
afterAll(() => dirs.cleanup())

const DATA = `
  CREATE TABLE documents (title text);
  INSERT INTO documents VALUES ('portable data');
  CREATE INDEX documents_trgm ON documents USING gin (title gin_trgm_ops);
`

async function start(options: CreateServerOptions) {
  const server = await startTestServer({
    extensions: ['pg_trgm'],
    ...options,
  })
  servers.push(server)
  return server
}

function query<T>(server: InternalSidegresServer, sql: string) {
  return server.transfer.run('test', {}, () => server.transfer.database.withInstance(async (pglite) => {
    return (await pglite.query<T>(sql)).rows
  }))
}

function activePolicy(server: InternalSidegresServer) {
  return server.transfer.run('test', {}, () => server.transfer.database.withInstance(hasManagedExtensionPolicy))
}

describe('extension policy transfers', { timeout: 90_000 }, () => {
  it.each([false, true])('applies the live policy after SQL replay (memory: %s)', async (memory) => {
    const root = await dirs.create('replace')
    const server = await start({
      dir: join(root, 'home'),
      dataDir: memory
        ? 'memory://'
        : join(root, 'db'),
      autoCreateExtension: true,
    })
    const input = join(root, 'input.sql')
    await writeFile(input, `
      DROP SCHEMA public CASCADE;
      CREATE SCHEMA public;
      CREATE EXTENSION pg_trgm;
      ${DATA}
    `)
    await expect(server.transfer.import({
      file: input,
      mode: 'replace',
      noBaseline: true,
    })).resolves.toMatchObject({ tableCount: 1, rowCount: 1 })
    expect(await activePolicy(server)).toBe(true)
    expect(await query(server, `SELECT title, similarity(title, title) AS match FROM documents`))
      .toEqual([
        { title: 'portable data', match: 1 },
      ])

    const conflict = join(root, 'conflict.sql')
    await writeFile(conflict, 'CREATE SCHEMA other; CREATE EXTENSION pg_trgm WITH SCHEMA other;')
    await expect(server.transfer.import({
      file: conflict,
      mode: 'replace',
      noBaseline: true,
    })).rejects.toThrow(/pg_trgm/)
    expect(await activePolicy(server)).toBe(true)
    expect(await query(server, 'SELECT title FROM documents')).toEqual([
      { title: 'portable data' },
    ])

    await server.transfer.run('test', {}, () => server.transfer.database.withInstance(pglite => pglite.exec(`
      RESET ALL;
      DROP SCHEMA public CASCADE;
      CREATE SCHEMA public;
      ${DATA}
    `)))
    expect(await query(server, 'SELECT title FROM documents')).toEqual([
      { title: 'portable data' },
    ])
  })

  it('retains the extension and data while reconciling a physical snapshot', async () => {
    const root = await dirs.create('snapshot')
    const source = await start({
      dir: join(root, 'source'),
      autoCreateExtension: true,
    })
    await source.transfer.run('test', {}, () => source.transfer.database.withInstance(pglite => pglite.exec(DATA)))
    await source.transfer.snapshotSave('managed')
    await source.transfer.reset()
    expect(await activePolicy(source)).toBe(true)
    await source.transfer.snapshotRestore('managed')
    expect(await activePolicy(source)).toBe(true)
    expect(await query(source, 'SELECT title FROM documents')).toEqual([
      { title: 'portable data' },
    ])

    const file = join(root, 'managed.tgz')
    await source.transfer.export({ file })
    const destination = await start({
      dir: join(root, 'destination'),
      dataDir: join(root, 'destination-data'),
      autoCreateExtension: false,
    })
    await destination.transfer.import({ file, mode: 'replace', noBaseline: true })
    expect(await activePolicy(destination)).toBe(false)
    expect(await query(destination, 'SELECT similarity(title, title) AS match FROM documents')).toEqual([
      { match: 1 },
    ])
  })

  it('strips the managed hook from live and offline SQL exports', async () => {
    const root = await dirs.create('dump')
    const dir = join(root, 'home')
    const dataDir = join(root, 'data')
    const server = await start({ dir, dataDir, autoCreateExtension: true })
    await server.transfer.run('test', {}, () => server.transfer.database.withInstance(pglite => pglite.exec(`
      ${DATA}
      CREATE FUNCTION public.observe_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$
        BEGIN RETURN; END;
      $$;
      CREATE EVENT TRIGGER user_observer ON ddl_command_end WHEN TAG IN ('CREATE TABLE')
        EXECUTE FUNCTION public.observe_ddl();
    `)))

    const live = join(root, 'live.sql')
    await server.transfer.export({ file: live })
    expect(await activePolicy(server)).toBe(true)
    await server.close()

    const offline = await openOffline({
      dir,
      dataDir,
      extensions: ['pg_trgm'],
    })
    const stopped = join(root, 'offline.sql')
    try {
      await offline.transfer.export({ file: stopped })
      expect(await offline.transfer.run('test', {}, () => offline.database.withInstance(hasManagedExtensionPolicy))).toBe(true)
    }
    finally {
      await offline.close()
    }

    for (const file of [live, stopped]) {
      const sql = await readFile(file, 'utf8')
      expect(sql.match(/CREATE EVENT TRIGGER[^;]+/gi)).toEqual([
        expect.stringContaining('user_observer'),
      ])
      expect(sql).toMatch(/CREATE EXTENSION IF NOT EXISTS pg_trgm/i)
      expect(sql).toContain('documents_trgm')
      await withTempInstance({
        extensions: ['pg_trgm'],
      }, async ({ pglite }) => {
        await pglite.exec(sql)
        expect((await pglite.query('SELECT title, public.similarity(title, title) AS match FROM public.documents')).rows)
          .toEqual([
            { title: 'portable data', match: 1 },
          ])
        expect(await hasManagedExtensionPolicy(pglite)).toBe(false)
      })
    }
  })
})
