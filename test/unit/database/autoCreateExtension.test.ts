import type { PGliteInstance } from '../../../src/database/index.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { createPGlite, hasManagedExtensionPolicy, reconcileAutoCreateExtension, removeManagedExtensionPolicy } from '../../../src/database/index.ts'

const instances: PGliteInstance[] = []

async function open(autoCreateExtension = false, loadDataDir?: Blob) {
  const instance = await createPGlite({
    extensions: ['pg_trgm'],
    autoCreateExtension,
    loadDataDir,
  })
  instances.push(instance)
  return instance
}

async function extensionSchema(instance: PGliteInstance) {
  const { rows } = await instance.pglite.query<{ name: string }>(`
    SELECT n.nspname AS name FROM pg_catalog.pg_extension AS e
    JOIN pg_catalog.pg_namespace AS n ON n.oid = e.extnamespace WHERE e.extname = 'pg_trgm'
  `)
  return rows[0]?.name
}

afterEach(async () => {
  for (const { pglite } of instances.splice(0)) {
    await pglite.close()
  }
})

describe('pg_trgm auto-create policy', () => {
  it('reconciles repeatedly and restores the index operator class on the same connection after RESET ALL', async () => {
    const instance = await open(true)
    expect(await extensionSchema(instance)).toBeUndefined()
    await reconcileAutoCreateExtension(instance, true)
    await reconcileAutoCreateExtension(instance, true)
    expect(await hasManagedExtensionPolicy(instance.pglite)).toBe(true)
    await instance.pglite.exec('DROP EXTENSION pg_trgm; CREATE SCHEMA unrelated')
    expect(await extensionSchema(instance)).toBeUndefined()

    await instance.pglite.exec(`
      RESET ALL;
      DROP SCHEMA public CASCADE;
      CREATE SCHEMA public;
      CREATE TABLE public.posts (title text);
      CREATE INDEX ON public.posts USING gin (title public.gin_trgm_ops);
    `)
    const { rows } = await instance.pglite.query('SELECT public.similarity(\'hello\', \'hello\') AS score')
    expect(rows).toEqual([
      { score: 1 },
    ])
  })

  it('arms the hook when public is missing at startup', async () => {
    const instance = await open(true)
    await instance.pglite.exec('DROP SCHEMA public CASCADE')
    await reconcileAutoCreateExtension(instance, true)
    expect(await hasManagedExtensionPolicy(instance.pglite)).toBe(true)
    expect(await extensionSchema(instance)).toBeUndefined()
    await instance.pglite.exec('CREATE SCHEMA public')
    expect(await extensionSchema(instance)).toBe('public')
  })

  it('keeps restored hook objects dormant when the receiving instance is off', async () => {
    const source = await open(true)
    await reconcileAutoCreateExtension(source, true)
    const clone = await open(false, await source.pglite.dumpDataDir('gzip'))
    expect(await hasManagedExtensionPolicy(clone.pglite)).toBe(true)
    await clone.pglite.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public')
    expect(await extensionSchema(clone)).toBeUndefined()
    await reconcileAutoCreateExtension(clone, false)
    expect(await hasManagedExtensionPolicy(clone.pglite)).toBe(false)
    expect(await extensionSchema(source)).toBe('public')
  })

  it('removes the owned hook without removing the extension, indexes, or unrelated objects', async () => {
    const instance = await open(true)
    await reconcileAutoCreateExtension(instance, true)
    await instance.pglite.exec(`
      CREATE TABLE public.posts (title text);
      CREATE INDEX posts_title_idx ON public.posts USING gin (title public.gin_trgm_ops);
      INSERT INTO public.posts VALUES ('hello');
      CREATE TABLE sidegres_extension_policy.unrelated (value int);
      INSERT INTO sidegres_extension_policy.unrelated VALUES (42);
    `)

    await removeManagedExtensionPolicy(instance.pglite)
    expect(await hasManagedExtensionPolicy(instance.pglite)).toBe(false)
    expect(await extensionSchema(instance)).toBe('public')
    const result = await instance.pglite.query(`
      SELECT title, pg_catalog.to_regclass('public.posts_title_idx') IS NOT NULL AS indexed,
        (SELECT value FROM sidegres_extension_policy.unrelated) AS value FROM public.posts
    `)
    expect(result.rows).toEqual([
      { title: 'hello', indexed: true, value: 42 },
    ])
  })

  it('leaves an unmarked policy name alone when off and refuses it when enabled', async () => {
    const instance = await open()
    await instance.pglite.exec('CREATE SCHEMA sidegres_extension_policy')
    await reconcileAutoCreateExtension(instance, false)
    expect(await hasManagedExtensionPolicy(instance.pglite)).toBe(false)
    await expect(reconcileAutoCreateExtension(instance, true)).rejects.toMatchObject({
      code: 'EXTENSION_SETUP_FAILED',
      message: expect.stringContaining('existing policy schema'),
    })
    expect(await extensionSchema(instance)).toBeUndefined()
    expect(await instance.pglite.query('SELECT pg_catalog.to_regnamespace(\'sidegres_extension_policy\') IS NOT NULL AS exists'))
      .toMatchObject({
        rows: [
          { exists: true },
        ],
      })
  })

  it('refuses moving pg_trgm from another schema and installs no hook', async () => {
    const instance = await open(true)
    await instance.pglite.exec('CREATE SCHEMA extensions; CREATE EXTENSION pg_trgm WITH SCHEMA extensions')
    await expect(reconcileAutoCreateExtension(instance, true)).rejects.toMatchObject({
      code: 'EXTENSION_SETUP_FAILED',
      message: expect.stringContaining('installed in schema "extensions"'),
    })
    expect(await hasManagedExtensionPolicy(instance.pglite)).toBe(false)
    expect(await extensionSchema(instance)).toBe('extensions')
  })

  it('detects an unmarked trigger even without the reserved schema', async () => {
    const instance = await open()
    await instance.pglite.exec(`
      CREATE FUNCTION public.user_hook() RETURNS event_trigger LANGUAGE plpgsql AS $body$
      BEGIN RETURN; END;
      $body$;
      CREATE EVENT TRIGGER sidegres_restore_pg_trgm ON ddl_command_end
      EXECUTE FUNCTION public.user_hook();
    `)
    await reconcileAutoCreateExtension(instance, false)
    expect(await hasManagedExtensionPolicy(instance.pglite)).toBe(false)
    await expect(reconcileAutoCreateExtension(instance, true)).rejects.toMatchObject({
      code: 'EXTENSION_SETUP_FAILED',
      message: expect.stringContaining('existing policy trigger sidegres_restore_pg_trgm'),
    })
    const { rows } = await instance.pglite.query(`
      SELECT evtname FROM pg_catalog.pg_event_trigger WHERE evtname = 'sidegres_restore_pg_trgm'
    `)
    expect(rows).toEqual([
      { evtname: 'sidegres_restore_pg_trgm' },
    ])
  })
})
