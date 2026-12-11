import type { CreateServerOptions, InternalSidegresServer } from '../../../src/createServer.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { hasUserObjects } from '../../../src/transfer/index.ts'
import { startTestServer } from '../../helpers/server.ts'

const servers: InternalSidegresServer[] = []

afterEach(() => Promise.all(servers.splice(0).map(server => server.close())))

async function start(options: CreateServerOptions = {}) {
  const server = await startTestServer(options)
  servers.push(server)
  return server
}

function present(server: InternalSidegresServer, sql = '') {
  return server.transfer.run('test', {}, () => server.transfer.database.withInstance(async (pglite) => {
    if (sql !== '')
      await pglite.exec(sql)
    return hasUserObjects(pglite)
  }))
}

describe('hasUserObjects', { timeout: 60_000 }, () => {
  it('treats a fresh database as empty', async () => {
    expect(await present(await start())).toBe(false)
  })

  it('counts a user-created schema without objects', async () => {
    const server = await start()
    expect(await present(server, 'CREATE SCHEMA app; GRANT USAGE ON SCHEMA app TO PUBLIC;')).toBe(true)
  })

  it('ignores the managed extension policy and pg_trgm', async () => {
    const server = await start({
      extensions: ['pg_trgm'],
      autoCreateExtension: true,
    })
    expect(await present(server)).toBe(false)
  })

  it('counts user objects in the policy schema when auto-create is on', async () => {
    const server = await start({
      extensions: ['pg_trgm'],
      autoCreateExtension: true,
    })
    expect(await present(server, 'CREATE TABLE sidegres_extension_policy.notes (body text);')).toBe(true)
  })

  it('counts an unmarked policy schema and function when auto-create is off', async () => {
    const server = await start()
    expect(await present(server, `
      CREATE SCHEMA sidegres_extension_policy;
      CREATE FUNCTION sidegres_extension_policy.restore_pg_trgm() RETURNS int LANGUAGE sql AS 'SELECT 1';
    `)).toBe(true)
  })

  it('counts a user-created role on its own', async () => {
    const server = await start()
    expect(await present(server, 'CREATE ROLE app_reader;')).toBe(true)
  })

  it('counts another database on its own', async () => {
    const server = await start()
    expect(await present(server, 'CREATE DATABASE other;')).toBe(true)
  })

  it('counts custom default privileges on their own', async () => {
    const server = await start()
    expect(await present(server, 'ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;')).toBe(true)
  })

  it('counts database settings on their own', async () => {
    const server = await start()
    expect(await present(server, `ALTER DATABASE postgres SET timezone TO 'UTC';`)).toBe(true)
  })

  it('counts a user-defined cast on its own', async () => {
    const server = await start()
    expect(await present(server, `CREATE CAST (time AS inet) WITH INOUT;`)).toBe(true)
  })

  it('counts a grant on the public schema on its own', async () => {
    const server = await start()
    expect(await present(server, `REVOKE USAGE ON SCHEMA public FROM PUBLIC;`)).toBe(true)
  })

  it('counts a grant on the database on its own', async () => {
    const server = await start()
    expect(await present(server, `REVOKE TEMPORARY ON DATABASE postgres FROM PUBLIC;`)).toBe(true)
  })

  it('counts an unmarked policy schema on its own', async () => {
    const server = await start()
    expect(await present(server, 'CREATE SCHEMA sidegres_extension_policy;')).toBe(true)
  })

  const trgm = 'CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;'
  const eventFunction = `CREATE FUNCTION public.on_ddl() RETURNS event_trigger LANGUAGE plpgsql AS 'BEGIN END';
    ALTER EXTENSION pg_trgm ADD FUNCTION public.on_ddl();`
  // [kind, setup (shared objects become extension members), the object itself, its ALTER EXTENSION name or null]
  const kinds: [string, string, string, string | null][] = [
    [
      'collation',
      '',
      'CREATE COLLATION public.c FROM "C";',
      'COLLATION public.c',
    ],
    [
      'operator',
      '',
      'CREATE OPERATOR public.=== (LEFTARG = int4, RIGHTARG = int4, FUNCTION = int4eq);',
      'OPERATOR public.=== (int4, int4)',
    ],
    [
      'operator family',
      '',
      'CREATE OPERATOR FAMILY public.f USING hash;',
      'OPERATOR FAMILY public.f USING hash',
    ],
    [
      'operator class',
      'CREATE OPERATOR FAMILY public.f USING hash; ALTER EXTENSION pg_trgm ADD OPERATOR FAMILY public.f USING hash;',
      'CREATE OPERATOR CLASS public.c FOR TYPE int4 USING hash FAMILY public.f AS OPERATOR 1 =, FUNCTION 1 hashint4(int4);',
      'OPERATOR CLASS public.c USING hash',
    ],
    [
      'text search configuration',
      '',
      'CREATE TEXT SEARCH CONFIGURATION public.cfg (COPY = pg_catalog.simple);',
      'TEXT SEARCH CONFIGURATION public.cfg',
    ],
    [
      'text search dictionary',
      '',
      'CREATE TEXT SEARCH DICTIONARY public.d (TEMPLATE = pg_catalog.simple);',
      'TEXT SEARCH DICTIONARY public.d',
    ],
    [
      'text search parser',
      '',
      'CREATE TEXT SEARCH PARSER public.p (START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype);',
      'TEXT SEARCH PARSER public.p',
    ],
    [
      'text search template',
      '',
      'CREATE TEXT SEARCH TEMPLATE public.t (LEXIZE = dsimple_lexize);',
      'TEXT SEARCH TEMPLATE public.t',
    ],
    [
      'conversion',
      '',
      `CREATE CONVERSION public.conv FOR 'UTF8' TO 'LATIN1' FROM pg_catalog.utf8_to_iso8859_1;`,
      'CONVERSION public.conv',
    ],
    [
      'extended statistics',
      'CREATE TABLE public.t (a int, b int); ALTER EXTENSION pg_trgm ADD TABLE public.t;',
      'CREATE STATISTICS public.s ON a, b FROM public.t;',
      null,
    ],
    [
      'event trigger',
      eventFunction,
      'CREATE EVENT TRIGGER on_ddl ON ddl_command_end EXECUTE FUNCTION public.on_ddl();',
      'EVENT TRIGGER on_ddl',
    ],
    [
      'foreign data wrapper',
      '',
      'CREATE FOREIGN DATA WRAPPER w;',
      'FOREIGN DATA WRAPPER w',
    ],
    [
      'foreign server',
      'CREATE FOREIGN DATA WRAPPER w; ALTER EXTENSION pg_trgm ADD FOREIGN DATA WRAPPER w;',
      'CREATE SERVER s FOREIGN DATA WRAPPER w;',
      'SERVER s',
    ],
    [
      'publication',
      '',
      'CREATE PUBLICATION p;',
      null,
    ],
    [
      'large object',
      '',
      'SELECT pg_catalog.lo_create(0);',
      null,
    ],
  ]

  it.each(kinds)('counts a user-created %s on its own', async (_kind, setup, create) => {
    const server = await start({
      extensions: ['pg_trgm'],
    })
    expect(await present(server, `${trgm} ${setup}`)).toBe(false)
    expect(await present(server, create)).toBe(true)
  })

  it.each(kinds.filter(([, , , member]) => member !== null))('ignores a %s that belongs to an extension', async (_kind, setup, create, member) => {
    const server = await start({
      extensions: ['pg_trgm'],
    })
    expect(await present(server, `${trgm} ${setup} ${create} ALTER EXTENSION pg_trgm ADD ${member ?? ''};`)).toBe(false)
  })
})
