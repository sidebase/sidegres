import type { Logger } from '../../../src/logger.ts'
import { PGlite } from '@electric-sql/pglite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPGlite } from '../../../src/database/index.ts'
import { SidegresError } from '../../../src/errors.ts'
import { silentLogger } from '../../../src/logger.ts'
import { compareDatabases, compareWithBaseline, deltaExclusions } from '../../../src/transfer/index.ts'

const TIMEOUT_MS = 90_000
const opened: PGlite[] = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map(pglite => pglite.close()))
})

async function pair(schema: string) {
  const baseline = (await createPGlite()).pglite
  const current = (await createPGlite()).pglite
  opened.push(baseline, current)
  await baseline.exec(schema)
  await current.exec(schema)
  return { baseline, current }
}

function options(extra: readonly string[] = [], logger: Logger = silentLogger) {
  return {
    excluded: deltaExclusions(extra),
    logger,
  }
}

async function mismatch(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (caught: unknown) => caught)
  if (!(error instanceof SidegresError))
    throw new Error(`expected a SidegresError, got ${String(error)}`)
  return error
}

describe('compare', () => {
  it('finds inserted, updated and deleted rows by primary key', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE TABLE parent (id int PRIMARY KEY, name text, note text);
      CREATE TABLE pair_key (a text, b int, v text, PRIMARY KEY (b, a));
      INSERT INTO parent VALUES (1, 'one', null), (2, 'two', 'x'), (3, 'three', null);
      INSERT INTO pair_key VALUES ('k', 1, 'a'), ('k', 2, 'b');`)
    await current.exec(`
      INSERT INTO parent VALUES (4, 'four', null);
      UPDATE parent SET note = 'changed' WHERE id = 2;
      DELETE FROM parent WHERE id = 3;
      UPDATE pair_key SET v = 'B' WHERE b = 2;`)

    const plan = await compareDatabases(baseline, current, options())

    expect(plan.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(plan.sequences).toEqual([])
    expect(plan.tables).toEqual([
      {
        kind: 'primaryKey',
        schema: 'public',
        table: 'pair_key',
        columns: ['a', 'b', 'v'],
        primaryKey: [
          {
            name: 'b',
            type: 'integer',
            castable: true,
          },
          {
            name: 'a',
            type: 'text',
            castable: true,
          },
        ],
        inserted: [],
        updated: [
          {
            key: '[2, "k"]',
            before: { a: 'k', b: '2', v: 'b' },
          },
        ],
        deleted: [],
      },
      {
        kind: 'primaryKey',
        schema: 'public',
        table: 'parent',
        columns: ['id', 'name', 'note'],
        primaryKey: [
          {
            name: 'id',
            type: 'integer',
            castable: true,
          },
        ],
        inserted: ['[4]'],
        updated: [
          {
            key: '[2]',
            before: { id: '2', name: 'two', note: 'x' },
          },
        ],
        deleted: [
          {
            key: '[3]',
            before: { id: '3', name: 'three', note: null },
          },
        ],
      },
    ])
  })

  it('reports nothing for equal data, also with a different physical column order', { timeout: TIMEOUT_MS }, async () => {
    const baseline = (await createPGlite()).pglite
    const current = (await createPGlite()).pglite
    opened.push(baseline, current)
    await baseline.exec(`CREATE TABLE item (id int PRIMARY KEY, name text, qty int); INSERT INTO item VALUES (1, 'a', 5)`)
    await current.exec(`CREATE TABLE item (qty int, name text, id int PRIMARY KEY); INSERT INTO item VALUES (5, 'a', 1)`)

    const plan = await compareDatabases(baseline, current, options())

    expect(plan.tables).toEqual([])
  })

  it('compares tables without a primary key as a multiset of rows', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE TABLE log (msg text, level int);
      INSERT INTO log VALUES ('a', 1), ('a', 1), ('b', 2), ('c', null);`)
    await current.exec(`
      DELETE FROM log WHERE ctid = (SELECT ctid FROM log WHERE msg = 'a' LIMIT 1);
      DELETE FROM log WHERE msg = 'b';
      INSERT INTO log VALUES ('c', null), ('d', 4);`)

    const plan = await compareDatabases(baseline, current, options())

    expect(plan.tables).toEqual([
      {
        kind: 'wholeRow',
        schema: 'public',
        table: 'log',
        columns: ['level', 'msg'],
        inserted: [
          {
            values: { level: null, msg: 'c' },
            count: 1,
          },
          {
            values: { level: '4', msg: 'd' },
            count: 1,
          },
        ],
        deleted: [
          {
            values: { level: '1', msg: 'a' },
            count: 1,
          },
          {
            values: { level: '2', msg: 'b' },
            count: 1,
          },
        ],
      },
    ])
  })

  it('leaves generated columns out', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE TABLE price (id int PRIMARY KEY, net int, gross int GENERATED ALWAYS AS (net * 2) STORED);
      INSERT INTO price (id, net) VALUES (1, 10);`)
    await current.exec(`UPDATE price SET net = 11 WHERE id = 1`)

    const plan = await compareDatabases(baseline, current, options())

    expect(plan.tables).toMatchObject([
      {
        table: 'price',
        columns: ['id', 'net'],
        updated: [
          {
            key: '[1]',
            before: { id: '1', net: '10' },
          },
        ],
      },
    ])
  })

  it('skips default and configured exclusions in data and fingerprint', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE SCHEMA prisma_contract;
      CREATE SCHEMA archive;
      CREATE TABLE _prisma_migrations (id text PRIMARY KEY);
      CREATE TABLE prisma_contract.marker (id int PRIMARY KEY);
      CREATE TABLE archive.old (id int PRIMARY KEY);
      CREATE TABLE audit (id serial PRIMARY KEY);
      CREATE TABLE kept (id int PRIMARY KEY);`)
    await current.exec(`
      INSERT INTO _prisma_migrations VALUES ('m1');
      INSERT INTO prisma_contract.marker VALUES (1);
      ALTER TABLE prisma_contract.marker ADD COLUMN extra text;
      INSERT INTO archive.old VALUES (1);
      ALTER TABLE archive.old ADD COLUMN extra text;
      INSERT INTO audit DEFAULT VALUES;
      INSERT INTO kept VALUES (1);`)

    const plan = await compareDatabases(baseline, current, options(['audit', 'archive.*']))

    expect(plan.tables.map(table => table.table)).toEqual(['kept'])
    expect(plan.sequences).toEqual([])
  })

  it('reports sequences whose value or is_called changed', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE TABLE item (id serial PRIMARY KEY);
      CREATE SEQUENCE counter;
      CREATE SEQUENCE untouched;
      SELECT setval('counter', 5, false);`)
    await current.exec(`INSERT INTO item DEFAULT VALUES; SELECT setval('counter', 5, true);`)

    const plan = await compareDatabases(baseline, current, options())

    expect(plan.sequences).toEqual([
      {
        schema: 'public',
        name: 'counter',
        lastValue: '5',
        isCalled: true,
      },
      {
        schema: 'public',
        name: 'item_id_seq',
        lastValue: '1',
        isCalled: true,
      },
    ])
  })

  it('fails with SCHEMA_MISMATCH naming the differing tables and columns', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE TABLE same (id int PRIMARY KEY);
      CREATE TABLE changed (id int PRIMARY KEY, name text);`)
    await current.exec(`ALTER TABLE changed ALTER COLUMN name SET NOT NULL; CREATE TABLE added (id int)`)

    const error = await mismatch(compareDatabases(baseline, current, options()))

    expect(error.code).toBe('SCHEMA_MISMATCH')
    expect(error.details).toMatchObject({
      tables: ['public.added', 'public.changed'],
      onlyInBaseline: ['public.changed.name:text:null:'],
      onlyInCurrent: ['public.added.id:integer:null:', 'public.changed.name:text:not null:'],
    })
  })

  it('warns about tables above the row limit', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE TABLE big (id int PRIMARY KEY);
      CREATE TABLE small (id int PRIMARY KEY);
      INSERT INTO big SELECT generate_series(1, 30000);
      INSERT INTO small VALUES (1);`)
    await current.exec(`DELETE FROM big WHERE id > 25000`)
    const warn = vi.fn()

    const plan = await compareDatabases(baseline, current, {
      ...options([], { ...silentLogger, warn }),
      largeTableRows: 2,
    })

    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('public.big')
    expect(plan.tables).toMatchObject([
      { table: 'big', inserted: [], updated: [] },
    ])
    expect(plan.tables[0]?.kind === 'primaryKey' && plan.tables[0].deleted.length).toBe(5000)
  })

  it('loads the baseline from a data directory archive', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`CREATE TABLE item (id int PRIMARY KEY, name text); INSERT INTO item VALUES (1, 'one');`)
    await current.exec(`INSERT INTO item VALUES (2, 'two')`)
    await baseline.exec('CHECKPOINT')
    const archive = await baseline.dumpDataDir('none')

    const plan = await compareWithBaseline({ loadDataDir: archive }, current, options())
    expect(plan.tables).toMatchObject([
      {
        table: 'item',
        inserted: ['[2]'],
      },
    ])

    await current.exec(`ALTER TABLE item ADD COLUMN extra int`)
    const close = vi.spyOn(PGlite.prototype, 'close')
    try {
      const error = await mismatch(compareWithBaseline({ loadDataDir: archive }, current, options()))
      expect(error.code).toBe('SCHEMA_MISMATCH')
      expect(close).toHaveBeenCalledTimes(1)
      expect(current.closed).toBe(false)
    }
    finally {
      close.mockRestore()
    }
  })

  it('reads baseline values for primary keys of many types', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE TYPE mood AS ENUM ('sad', 'happy');
      CREATE TABLE typed (
        u uuid, ts timestamptz, n numeric, b bytea, m mood, f float8, note text,
        PRIMARY KEY (u, ts, n, b, m, f)
      );
      CREATE TABLE arr (k int[] PRIMARY KEY, note text);
      INSERT INTO typed VALUES
        ('6f1b6a3e-0000-4000-8000-000000000001', '2026-01-02 03:04:05.678+02', 1.50, '\\x00ff', 'happy', 0.1, 'a'),
        ('6f1b6a3e-0000-4000-8000-000000000002', '2026-01-02 03:04:05+00', -2, 'x\"y', 'sad', 1e-7, 'b');
      INSERT INTO arr VALUES ('{1,2}', 'a'), ('{3}', 'b');`)
    await current.exec(`
      UPDATE typed SET note = 'changed' WHERE n = 1.50;
      DELETE FROM typed WHERE n = -2;
      UPDATE arr SET note = 'changed' WHERE k = '{1,2}';
      DELETE FROM arr WHERE k = '{3}';`)

    const plan = await compareDatabases(baseline, current, options())

    expect(plan.tables).toMatchObject([
      {
        table: 'arr',
        updated: [
          {
            before: { k: '{1,2}', note: 'a' },
          },
        ],
        deleted: [
          {
            before: { k: '{3}', note: 'b' },
          },
        ],
      },
      {
        table: 'typed',
        updated: [
          {
            before: { n: '1.50', note: 'a', m: 'happy' },
          },
        ],
        deleted: [
          {
            before: { n: '-2', note: 'b', f: '1e-07' },
          },
        ],
      },
    ])
  })
})
