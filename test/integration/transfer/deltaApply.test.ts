import type { PGlite } from '@electric-sql/pglite'
import type { OnConflict } from '../../../src/transfer/index.ts'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { createPGlite, Database } from '../../../src/database/index.ts'
import { SidegresError } from '../../../src/errors.ts'
import { silentLogger } from '../../../src/logger.ts'
import { applyDelta, compareDatabases, deltaExclusions, isDeltaFile, readDeltaHeader, TransferService, writeDeltaFile } from '../../../src/transfer/index.ts'
import { tempDirs } from '../home/helpers.ts'
import { applyTo, deltaText, fingerprintData } from './deltaHelpers.ts'

const TIMEOUT_MS = 90_000
const SCHEMA = `
  CREATE TABLE parent (id int PRIMARY KEY, name text);
  CREATE TABLE child (id int PRIMARY KEY, parent_id int REFERENCES parent, note text);
  CREATE TABLE a (id int PRIMARY KEY, b_id int);
  CREATE TABLE b (id int PRIMARY KEY, a_id int REFERENCES a);
  ALTER TABLE a ADD FOREIGN KEY (b_id) REFERENCES b;
  INSERT INTO parent VALUES (1, 'one'), (2, 'two');
  INSERT INTO child VALUES (10, 1, 'a'), (11, 2, 'b');`
const CHANGES = `
  INSERT INTO parent VALUES (3, 'three');
  INSERT INTO child VALUES (12, 3, 'new');
  UPDATE parent SET name = 'uno' WHERE id = 1;
  DELETE FROM child WHERE id = 11;
  SET session_replication_role = replica;
  INSERT INTO a VALUES (1, 1);
  INSERT INTO b VALUES (1, 1);
  SET session_replication_role = origin;`

const dirs = tempDirs('transfer-delta-apply')
const opened: PGlite[] = []
const databases: Database[] = []

afterEach(async () => {
  await Promise.all(databases.splice(0).map(database => database.close()))
  await Promise.all(opened.splice(0).map(pglite => pglite.closed
    ? undefined
    : pglite.close()))
})

afterAll(() => dirs.cleanup())

const context = {
  signal: new AbortController().signal,
  progress: () => {},
  checkAborted: () => {},
  elapsedMs: () => 0,
}

async function instance(sql: string) {
  const created = await createPGlite()
  opened.push(created.pglite)
  await created.pglite.exec(sql)
  return created
}

/** A delta from SCHEMA to SCHEMA + CHANGES, and a receiver at SCHEMA plus `receiverSql`. */
async function setup(receiverSql = '') {
  const baseline = (await instance(SCHEMA)).pglite
  const current = (await instance(`${SCHEMA}${CHANGES}`)).pglite
  const receiverInstance = await instance(`${SCHEMA}${receiverSql}`)
  const receiver = receiverInstance.pglite
  const plan = await compareDatabases(baseline, current, {
    excluded: deltaExclusions(),
    logger: silentLogger,
  })
  const file = join(await dirs.create('delta'), 'delta.sql')
  await writeDeltaFile({
    plan,
    current,
    header: { baseline: '@capture 2026-11-27T10:00:00.000Z', createdAt: '2026-11-27T10:12:31.000Z' },
    file,
    force: false,
  })
  return {
    current,
    receiver,
    receiverInstance,
    file,
    plan,
  }
}

function apply(receiver: PGlite, file: string, onConflict?: OnConflict, options: { strict?: boolean, warn?: (message: string) => void } = {}) {
  return applyDelta(receiver, file, {
    context,
    logger: { ...silentLogger, warn: options.warn ?? (() => {}) },
    excluded: deltaExclusions(),
    onConflict,
    strict: options.strict,
  })
}

async function rows(pglite: PGlite, sql: string) {
  return (await pglite.query<Record<string, unknown>>(sql)).rows
}

async function failure(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (caught: unknown) => caught)
  if (!(error instanceof SidegresError))
    throw new Error(`expected a SidegresError, got ${String(error)}`)
  return error
}

describe('delta apply', () => {
  const TRIGGERS = `
    CREATE TABLE item (id serial PRIMARY KEY, name text);
    CREATE TABLE audit (id serial PRIMARY KEY, item_id int, op text);
    CREATE TABLE counter (k text PRIMARY KEY, n int);
    INSERT INTO counter VALUES ('items', 0);
    CREATE FUNCTION audit_item() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO audit (item_id, op) VALUES (NEW.id, TG_OP); UPDATE counter SET n = n + 1; RETURN NEW; END $$;
    CREATE TRIGGER audit_item AFTER INSERT OR UPDATE ON item FOR EACH ROW EXECUTE FUNCTION audit_item();
    CREATE TABLE meas (id int, at date, PRIMARY KEY (id, at)) PARTITION BY RANGE (at);
    CREATE TABLE meas_2026 PARTITION OF meas FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
    CREATE FUNCTION count_meas() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE counter SET n = n + 1; RETURN NEW; END $$;
    CREATE TRIGGER count_meas AFTER INSERT ON meas FOR EACH ROW EXECUTE FUNCTION count_meas();
    CREATE VIEW item_names AS SELECT id, name FROM item;
    CREATE FUNCTION insert_item_name() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO item (name) VALUES (NEW.name); RETURN NEW; END $$;
    CREATE TRIGGER insert_item_name INSTEAD OF INSERT ON item_names FOR EACH ROW EXECUTE FUNCTION insert_item_name();
    INSERT INTO item (name) VALUES ('a');`
  const TRIGGER_CHANGES = `
    INSERT INTO item (name) VALUES ('b');
    UPDATE item SET name = 'a2' WHERE name = 'a';
    INSERT INTO meas VALUES (1, '2026-05-01');`

  it('does not fire user triggers again: their effects are in the delta already', { timeout: TIMEOUT_MS }, async () => {
    const baseline = (await instance(TRIGGERS)).pglite
    const current = (await instance(`${TRIGGERS}${TRIGGER_CHANGES}`)).pglite
    const receiver = (await instance(TRIGGERS)).pglite
    await applyTo(receiver, await deltaText(baseline, current), await dirs.create('triggers'))
    expect(await fingerprintData(receiver)).toEqual(await fingerprintData(current))
    expect((await receiver.query('SELECT count(*)::int AS n FROM audit')).rows).toEqual([
      { n: 3 },
    ])
    expect((await receiver.query('SELECT n FROM counter')).rows).toEqual([
      { n: 4 },
    ])
    // Triggers are back on afterwards, and the sequences continue after the delta's rows.
    await receiver.exec(`INSERT INTO item (name) VALUES ('c'); INSERT INTO meas VALUES (2, '2026-06-01')`)
    expect((await receiver.query('SELECT max(id)::int AS id FROM audit')).rows).toEqual([
      { id: 4 },
    ])
    expect((await receiver.query('SELECT n FROM counter')).rows).toEqual([
      { n: 6 },
    ])
  })

  it('re-enables triggers after a deferred foreign key without sequence updates', { timeout: TIMEOUT_MS }, async () => {
    const schema = `
      CREATE TABLE books (id int PRIMARY KEY);
      CREATE TABLE pages (id int PRIMARY KEY, book_id int REFERENCES books DEFERRABLE INITIALLY DEFERRED);
      CREATE TABLE log (n int);
      CREATE FUNCTION log_page() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO log VALUES (1); RETURN NEW; END $$;
      CREATE TRIGGER log_page AFTER INSERT ON pages FOR EACH ROW EXECUTE FUNCTION log_page();
      INSERT INTO books VALUES (1);`
    const baseline = (await instance(schema)).pglite
    const current = (await instance(`${schema} INSERT INTO pages VALUES (7, 1);`)).pglite
    const receiver = (await instance(schema)).pglite
    await applyTo(receiver, await deltaText(baseline, current), await dirs.create('deferred-trigger'))
    expect(await fingerprintData(receiver)).toEqual(await fingerprintData(current))
    expect((await receiver.query(`SELECT tgenabled FROM pg_trigger WHERE tgname = 'log_page'`)).rows).toEqual([
      { tgenabled: 'O' },
    ])
  })

  it('keeps each partition\'s own trigger mode', { timeout: TIMEOUT_MS }, async () => {
    const baseline = (await instance(TRIGGERS)).pglite
    const current = (await instance(`${TRIGGERS}${TRIGGER_CHANGES}`)).pglite
    const receiver = (await instance(`${TRIGGERS}
      CREATE TABLE meas_2027 PARTITION OF meas FOR VALUES FROM ('2027-01-01') TO ('2028-01-01');
      ALTER TABLE meas_2026 DISABLE TRIGGER count_meas;
      ALTER TABLE meas_2027 ENABLE ALWAYS TRIGGER count_meas;`)).pglite
    const modes = async () => (await receiver.query(`SELECT c.relname AS "table", t.tgenabled AS mode FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE t.tgname = 'count_meas' ORDER BY 1`)).rows
    const before = await modes()
    expect(before).toEqual([
      { table: 'meas', mode: 'O' },
      { table: 'meas_2026', mode: 'D' },
      { table: 'meas_2027', mode: 'A' },
    ])
    await applyTo(receiver, await deltaText(baseline, current), await dirs.create('partition-modes'))
    expect(await modes()).toEqual(before)
    // The disabled partition trigger did not fire for the delta's row, and stays off.
    expect((await receiver.query(`SELECT count(*)::int AS n FROM meas`)).rows).toEqual([
      { n: 1 },
    ])
  })

  it('names the table of the violated key, not the statement\'s', { timeout: TIMEOUT_MS }, async () => {
    const baseline = (await instance(TRIGGERS)).pglite
    const current = (await instance(`${TRIGGERS}${TRIGGER_CHANGES}`)).pglite
    // An ALWAYS trigger fires even in replica mode: its audit row collides with the delta's own.
    const receiver = (await instance(`${TRIGGERS}; ALTER TABLE item ENABLE ALWAYS TRIGGER audit_item;`)).pglite
    const error = await applyTo(receiver, await deltaText(baseline, current), await dirs.create('always')).then(() => null, (caught: unknown) => caught)
    expect(error).toBeInstanceOf(SidegresError)
    expect(error).toMatchObject({
      code: 'IMPORT_FAILED',
      message: expect.stringContaining('duplicate key in "public"."audit"'),
    })
  })

  it.each(['current', 'legacy'])('validates deferred constraints before %s sequence updates', { timeout: TIMEOUT_MS }, async (version) => {
    const schema = `
      CREATE TABLE parent (id int PRIMARY KEY);
      CREATE TABLE child (
        id serial PRIMARY KEY,
        parent_id int REFERENCES parent DEFERRABLE INITIALLY DEFERRED
      );`
    const baseline = (await instance(`${schema} INSERT INTO parent VALUES (1);`)).pglite
    const current = (await instance(`
      ${schema}
      INSERT INTO parent VALUES (1);
      INSERT INTO child (id, parent_id) VALUES (42, 1);
      SELECT setval('child_id_seq', 42);
    `)).pglite
    const receiver = (await instance(schema)).pglite
    const plan = await compareDatabases(baseline, current, {
      excluded: deltaExclusions(),
      logger: silentLogger,
    })
    const file = join(await dirs.create('deferred-sequence'), 'delta.sql')
    await writeDeltaFile({
      plan,
      current,
      header: { baseline: '@capture', createdAt: '2026-11-27T10:12:31.000Z' },
      file,
      force: false,
    })
    if (version === 'legacy') {
      const contents = await readFile(file, 'utf8')
      await writeFile(file, contents.replace('SET CONSTRAINTS ALL IMMEDIATE;\n', ''))
    }

    const sequenceSql = 'SELECT last_value::int, is_called FROM child_id_seq'
    const before = await rows(receiver, sequenceSql)
    await expect(apply(receiver, file, 'error', { strict: true })).rejects.toMatchObject({
      code: 'IMPORT_FAILED',
      cause: { code: '23503' },
    })
    expect(await rows(receiver, 'SELECT id FROM child')).toEqual([])
    expect(await rows(receiver, sequenceSql)).toEqual(before)

    await receiver.exec('INSERT INTO parent VALUES (1)')
    await apply(receiver, file, 'error', { strict: true })
    expect(await rows(receiver, 'SELECT id FROM child')).toEqual([
      { id: 42 },
    ])
    expect(await rows(receiver, sequenceSql)).toEqual([
      { last_value: 42, is_called: true },
    ])
  })

  it('rejects a generated sequence statement ahead of row changes', { timeout: TIMEOUT_MS }, async () => {
    const receiver = (await instance('CREATE TABLE t (id serial PRIMARY KEY)')).pglite
    const file = join(await dirs.create('misplaced-sequence'), 'delta.sql')
    await writeFile(file, [
      '-- sidegres delta v1',
      'BEGIN;',
      `SELECT pg_catalog.setval('"public"."t_id_seq"', 42, true);`,
      'INSERT INTO t (id) VALUES (7);',
      'COMMIT;',
    ].join('\n'))

    await expect(apply(receiver, file)).rejects.toMatchObject({
      code: 'IMPORT_FAILED',
      details: { line: 3 },
    })
    expect(await rows(receiver, 'SELECT id FROM t')).toEqual([])
    expect(await rows(receiver, 'SELECT last_value::int, is_called FROM t_id_seq')).toEqual([
      { last_value: 1, is_called: false },
    ])
  })

  it('recognises the header', { timeout: TIMEOUT_MS }, async () => {
    const { file, plan } = await setup()
    const plain = join(await dirs.create('plain'), 'plain.sql')
    await writeFile(plain, 'SELECT 1;\n')

    expect(await isDeltaFile(file)).toBe(true)
    expect(await isDeltaFile(plain)).toBe(false)
    expect(await readDeltaHeader(file)).toEqual({
      baseline: '@capture 2026-11-27T10:00:00.000Z',
      fingerprint: plan.fingerprint,
      created: expect.stringMatching(/^2026-11-27T10:12:31.000Z by sidegres /),
    })
  })

  it('applies on the baseline in one transaction and leaves the session clean', { timeout: TIMEOUT_MS }, async () => {
    const { current, receiver, file } = await setup()

    const result = await apply(receiver, file)

    expect(result).toEqual({
      statementCount: 11,
      appliedCount: 6,
      skippedCount: 0,
      upsertedCount: 0,
    })
    const after = await compareDatabases(receiver, current, {
      excluded: deltaExclusions(),
      logger: silentLogger,
    })
    expect(after.tables).toEqual([])
    expect(receiver.isInTransaction()).toBe(false)
    expect(await rows(receiver, 'SHOW session_replication_role')).toEqual([
      { session_replication_role: 'origin' },
    ])
  })

  it('rolls back if cancellation arrives after the last statement', { timeout: TIMEOUT_MS }, async () => {
    const { receiver, file } = await setup()
    const before = await rows(receiver, 'SELECT * FROM parent ORDER BY id')
    const controller = new AbortController()
    await expect(applyDelta(receiver, file, {
      context: {
        ...context,
        signal: controller.signal,
        progress: () => controller.abort(new SidegresError('ABORTED', 'cancelled before commit')),
        checkAborted: () => controller.signal.throwIfAborted(),
      },
      logger: silentLogger,
      excluded: deltaExclusions(),
      progressEvery: 11,
    })).rejects.toMatchObject({ code: 'ABORTED' })
    expect(await rows(receiver, 'SELECT * FROM parent ORDER BY id')).toEqual(before)
    expect(receiver.isInTransaction()).toBe(false)
  })

  it('error: a duplicate key rolls back and names table and key', { timeout: TIMEOUT_MS }, async () => {
    const { receiver, file } = await setup(`INSERT INTO parent VALUES (3, 'mine');`)

    const error = await failure(apply(receiver, file))

    expect(error.code).toBe('IMPORT_FAILED')
    expect(error.message).toContain('duplicate key in "public"."parent"')
    expect(error.details).toMatchObject({ table: '"public"."parent"', key: 'Key (id)=(3) already exists.' })
    expect(await rows(receiver, 'SELECT id, name FROM parent ORDER BY id')).toEqual([
      { id: 1, name: 'one' },
      { id: 2, name: 'two' },
      { id: 3, name: 'mine' },
    ])
    expect(await rows(receiver, 'SELECT count(*)::int AS n FROM child')).toEqual([
      { n: 2 },
    ])
  })

  it('error: an UPDATE or DELETE without a row rolls back and names table and key', { timeout: TIMEOUT_MS }, async () => {
    const { receiver, file } = await setup(`DELETE FROM child WHERE id = 11;`)

    const error = await failure(apply(receiver, file))

    expect(error.code).toBe('IMPORT_FAILED')
    expect(error.details).toMatchObject({ table: '"public"."child"', key: `"id" = '11'` })
    expect(error.message).toContain('DELETE on "public"."child" affected no row')
    expect(await rows(receiver, 'SELECT count(*)::int AS n FROM parent')).toEqual([
      { n: 2 },
    ])
  })

  it('update: upserts conflicting inserts and skips statements without a row', { timeout: TIMEOUT_MS }, async () => {
    const { receiver, file } = await setup(`
      INSERT INTO parent VALUES (3, 'mine');
      DELETE FROM child WHERE id = 11;
      DELETE FROM child WHERE id = 10;
      DELETE FROM parent WHERE id = 1;`)

    const result = await apply(receiver, file, 'update')

    expect(result).toMatchObject({ appliedCount: 4, skippedCount: 2, upsertedCount: 1 })
    expect(await rows(receiver, 'SELECT id, name FROM parent ORDER BY id')).toEqual([
      { id: 2, name: 'two' },
      { id: 3, name: 'three' },
    ])
    expect(await rows(receiver, 'SELECT id FROM child ORDER BY id')).toEqual([
      { id: 12 },
    ])
  })

  it('skip: keeps existing rows and skips statements without a row', { timeout: TIMEOUT_MS }, async () => {
    const { receiver, file } = await setup(`
      INSERT INTO parent VALUES (3, 'mine');
      DELETE FROM child WHERE id = 11;`)

    const result = await apply(receiver, file, 'skip')

    expect(result).toMatchObject({ appliedCount: 4, skippedCount: 2, upsertedCount: 0 })
    expect(await rows(receiver, 'SELECT id, name FROM parent ORDER BY id')).toEqual([
      { id: 1, name: 'uno' },
      { id: 2, name: 'two' },
      { id: 3, name: 'mine' },
    ])
  })

  it('warns on a fingerprint mismatch and fails with --strict', { timeout: TIMEOUT_MS }, async () => {
    const { receiver, file } = await setup(`ALTER TABLE parent ADD COLUMN extra int;`)
    const warn = vi.fn()

    const error = await failure(apply(receiver, file, 'error', { strict: true }))
    expect(error.code).toBe('SCHEMA_MISMATCH')
    expect(await rows(receiver, 'SELECT count(*)::int AS n FROM parent')).toEqual([
      { n: 2 },
    ])

    await apply(receiver, file, 'error', { warn })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('differs from the database')
  })

  it('is detected by the import service, merge only', { timeout: TIMEOUT_MS }, async () => {
    const { receiverInstance, file } = await setup()
    const root = await dirs.create('service')
    const database = new Database(receiverInstance, {
      options: { borrowAfterMs: 0, backgroundTasks: false },
      logger: silentLogger,
    })
    databases.push(database)
    const transfer = new TransferService({
      database,
      home: {
        homeDir: join(root, 'home'),
        dataDir: join(root, 'data'),
      },
      logger: silentLogger,
      options: { extensions: [], synchronousCommit: false },
    })
    const plain = join(root, 'plain.sql')
    await writeFile(plain, 'SELECT 1;\n')

    await expect(transfer.import({ file, mode: 'replace' })).rejects.toMatchObject({ code: 'USAGE' })
    await expect(transfer.import({ file: plain, mode: 'merge', onConflict: 'skip' })).rejects.toMatchObject({ code: 'USAGE' })
    await expect(transfer.import({ file: plain, mode: 'merge', strict: true })).rejects.toMatchObject({ code: 'USAGE' })
    const controller = new AbortController()
    await expect(transfer.import({
      file,
      mode: 'merge',
      signal: controller.signal,
      onProgress(event) {
        if (event.phase === 'verify') {
          controller.abort()
        }
      },
    })).rejects.toMatchObject({ code: 'ABORTED' })
    expect(await rows(receiverInstance.pglite, 'SELECT id FROM parent ORDER BY id')).toEqual([
      { id: 1 },
      { id: 2 },
    ])
    await expect(transfer.import({ file, mode: 'merge', onConflict: 'skip' })).resolves.toMatchObject({
      operation: 'import',
      format: 'delta',
      file,
      appliedCount: 6,
      skippedCount: 0,
      upsertedCount: 0,
      tableCount: 4,
      rowCount: 7,
    })
  })

  it('update: leaves GENERATED ALWAYS identity columns out of the upsert', { timeout: TIMEOUT_MS }, async () => {
    const tableSql = `CREATE TABLE item (id int PRIMARY KEY, seq int GENERATED ALWAYS AS IDENTITY, name text);`
    const baseline = (await instance(tableSql)).pglite
    const current = (await instance(`${tableSql} INSERT INTO item (id, name) VALUES (1, 'theirs');`)).pglite
    const receiver = (await instance(`${tableSql} INSERT INTO item (id, seq, name) OVERRIDING SYSTEM VALUE VALUES (1, 50, 'mine');`)).pglite
    const plan = await compareDatabases(baseline, current, {
      excluded: deltaExclusions(),
      logger: silentLogger,
    })
    const file = join(await dirs.create('identity'), 'delta.sql')
    await writeDeltaFile({
      plan,
      current,
      header: { baseline: 'x', createdAt: 'y' },
      file,
      force: false,
    })

    const result = await apply(receiver, file, 'update')

    expect(result).toMatchObject({ upsertedCount: 1, skippedCount: 0 })
    expect(await rows(receiver, 'SELECT id, seq, name FROM item')).toEqual([
      { id: 1, seq: 50, name: 'theirs' },
    ])
  })
})
