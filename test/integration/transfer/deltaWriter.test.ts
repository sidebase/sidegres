import type { PGlite } from '@electric-sql/pglite'
import type { DeltaPlan } from '../../../src/transfer/index.ts'
import { readFile, stat } from 'node:fs/promises'
import process from 'node:process'
import { join } from 'pathe'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { createPGlite } from '../../../src/database/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { applySql, compareDatabases, deltaExclusions, readScript, renderDelta, writeDeltaFile } from '../../../src/transfer/index.ts'
import { TOOL_VERSION } from '../../../src/version.ts'
import { tempDirs } from '../home/helpers.ts'

const TIMEOUT_MS = 90_000
const HEADER = {
  baseline: '@capture 2026-11-27T10:00:00.000Z',
  createdAt: '2026-11-27T10:12:31.000Z',
}
const fixtureDir = join(import.meta.dirname, '../../fixtures/delta')
const dirs = tempDirs('transfer-delta-writer')
const opened: PGlite[] = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map(pglite => pglite.close()))
})

afterAll(() => dirs.cleanup())

async function pair(schema: string) {
  const baseline = (await createPGlite()).pglite
  const current = (await createPGlite()).pglite
  opened.push(baseline, current)
  await baseline.exec(schema)
  await current.exec(schema)
  return { baseline, current }
}

function compare(baseline: PGlite, current: PGlite) {
  return compareDatabases(baseline, current, {
    excluded: deltaExclusions(),
    logger: silentLogger,
  })
}

async function render(plan: DeltaPlan, current: PGlite) {
  let text = ''
  const result = await renderDelta({
    plan,
    current,
    header: HEADER,
    write: async (chunk) => {
      text += chunk
    },
  })
  return { text, ...result }
}

const context = {
  signal: new AbortController().signal,
  progress: () => {},
  checkAborted: () => {},
  elapsedMs: () => 0,
}

/** Writes the delta, applies it to the baseline and checks that nothing differs any more. */
async function roundTrip(baseline: PGlite, current: PGlite) {
  const plan = await compare(baseline, current)
  const file = join(await dirs.create('delta'), 'delta.sql')
  const written = await writeDeltaFile({
    plan,
    current,
    header: HEADER,
    file,
    force: false,
  })
  await applySql(baseline, file, { context })
  const after = await compare(baseline, current)
  expect(after.tables).toEqual([])
  expect(after.sequences).toEqual([])
  return { ...written, text: await readFile(file, 'utf8') }
}

describe('writer', () => {
  it('renders the expected file for a small fixture', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE TABLE parent (id int PRIMARY KEY, name text);
      CREATE TABLE child (id int PRIMARY KEY, parent_id int REFERENCES parent, note text);
      CREATE TABLE tag (label text, weight int);
      CREATE SEQUENCE counter;
      INSERT INTO parent VALUES (1, 'one'), (2, 'two');
      INSERT INTO child VALUES (10, 1, 'a'), (11, 2, 'b');
      INSERT INTO tag VALUES ('x', 1), ('x', 1);`)
    await current.exec(`
      INSERT INTO parent VALUES (3, 'three');
      INSERT INTO child VALUES (12, 3, 'new');
      DELETE FROM child WHERE id = 11;
      DELETE FROM parent WHERE id = 2;
      UPDATE child SET note = E'it\\'s\\nmulti' WHERE id = 10;
      DELETE FROM tag WHERE ctid = (SELECT ctid FROM tag LIMIT 1);
      INSERT INTO tag VALUES ('y', NULL);
      SELECT setval('counter', 7);`)
    const plan = await compare(baseline, current)

    const { text, changes, statementCount } = await render(plan, current)

    const expected = (await readFile(join(fixtureDir, 'basic.sql'), 'utf8'))
      .replace('{{schema}}', plan.fingerprint)
      .replace('{{version}}', TOOL_VERSION)
    expect(text).toBe(expected)
    expect(statementCount).toBe(8)
    expect(changes).toEqual([
      {
        table: 'public.child',
        inserted: 1,
        updated: 1,
        deleted: 1,
      },
      {
        table: 'public.parent',
        inserted: 1,
        updated: 0,
        deleted: 1,
      },
      {
        table: 'public.tag',
        inserted: 1,
        updated: 0,
        deleted: 1,
      },
    ])
  })

  it('keeps newlines, quotes and backslashes through write, script split and apply', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE TYPE mood AS ENUM ('sad', 'happy');
      CREATE TABLE item (
        id int PRIMARY KEY, txt text, js jsonb, bin bytea, nums int[], amount numeric, at timestamptz, m mood, f float8, gap interval
      );
      CREATE TABLE note (body text, meta json);`)
    await current.exec(`
      INSERT INTO item VALUES
        (1, E'line one\\nline two; -- not a comment\\n''quoted'' \\\\ back', '{"a": "x\\"y", "b": [1, null]}', '\\x00ff5c', '{1,NULL,3}', 12345.678900, '2026-01-02 03:04:05.123+05:30', 'happy', 0.1, '1 year 2 days 03:04:05'),
        (2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'NaN', NULL);
      INSERT INTO note VALUES (E'a\\r\\nb', '{"k": 1}'), (E'a\\r\\nb', '{"k": 1}');`)

    const { text } = await roundTrip(baseline, current)

    const items = []
    for await (const item of readScript([text]))
      items.push(item)
    expect(items.filter(item => item.kind === 'statement' && item.sql.startsWith('INSERT'))).toHaveLength(4)
  })

  it('updates only changed columns', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE TABLE item (id int PRIMARY KEY, a text, b text, c text);
      INSERT INTO item VALUES (1, 'a', 'b', 'c');`)
    await current.exec(`UPDATE item SET b = 'B', c = NULL WHERE id = 1`)

    const { text } = await roundTrip(baseline, current)

    expect(text).toContain(`UPDATE ONLY "public"."item" SET "b" = 'B', "c" = NULL WHERE "id" = '1';\n`)
  })

  it('wraps a two-table cycle in session_replication_role', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE TABLE a (id int PRIMARY KEY, b_id int);
      CREATE TABLE b (id int PRIMARY KEY, a_id int REFERENCES a);
      ALTER TABLE a ADD FOREIGN KEY (b_id) REFERENCES b;
      CREATE TABLE plain (id int PRIMARY KEY);`)
    await current.exec(`
      SET session_replication_role = replica;
      INSERT INTO a VALUES (1, 1);
      INSERT INTO b VALUES (1, 1);
      SET session_replication_role = origin;
      INSERT INTO plain VALUES (1);`)

    const { text } = await roundTrip(baseline, current)

    expect(text).toContain([
      '-- foreign-key cycle: "public"."a", "public"."b"; session_replication_role needs superuser on a real Postgres',
      'SET LOCAL session_replication_role = replica;',
      `INSERT INTO "public"."a" ("b_id", "id") VALUES ('1', '1');`,
      `INSERT INTO "public"."b" ("a_id", "id") VALUES ('1', '1');`,
      'SET LOCAL session_replication_role = origin;',
    ].join('\n'))
    expect(text.match(/session_replication_role = replica/g)).toHaveLength(1)
  })

  it('orders rows of a self-referencing table without disabling foreign keys', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE TABLE node (id int PRIMARY KEY, parent_id int REFERENCES node);
      INSERT INTO node VALUES (100, NULL), (101, 100), (102, 101);`)
    await current.exec(`
      INSERT INTO node VALUES (1, NULL), (5, 1), (3, 5), (2, 3), (4, 1);
      DELETE FROM node WHERE id IN (102, 101, 100);`)

    const { text } = await roundTrip(baseline, current)

    expect(text).not.toContain('session_replication_role = replica')
    const inserted = [
      ...text.matchAll(/INSERT INTO "public"."node" \("id", "parent_id"\) VALUES \('(\d+)'/g),
    ].map(match => match[1])
    expect(inserted).toEqual(['1', '5', '3', '2', '4'])
    const deleted = [
      ...text.matchAll(/DELETE FROM ONLY "public"."node" WHERE "id" = '(\d+)'/g),
    ].map(match => match[1])
    expect(deleted).toEqual(['102', '101', '100'])
  })

  it('falls back to session_replication_role for self-referencing rows in a cycle', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`CREATE TABLE node (id int PRIMARY KEY, peer int REFERENCES node);`)
    await current.exec(`
      SET session_replication_role = replica;
      INSERT INTO node VALUES (1, 2), (2, 1);
      SET session_replication_role = origin;`)

    const { text } = await roundTrip(baseline, current)

    expect(text).toContain('-- self-referencing rows of "public"."node" form a cycle; session_replication_role needs superuser on a real Postgres\nSET LOCAL session_replication_role = replica;')
  })

  it('moves a child away from a deleted parent before the delete', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE TABLE parent (id int PRIMARY KEY);
      CREATE TABLE child (id int PRIMARY KEY, parent_id int REFERENCES parent ON DELETE CASCADE);
      INSERT INTO parent VALUES (1), (2);
      INSERT INTO child VALUES (10, 1), (11, 1);`)
    await current.exec(`
      UPDATE child SET parent_id = 2 WHERE id = 10;
      DELETE FROM parent WHERE id = 1;`)

    const { text, changes } = await roundTrip(baseline, current)

    const update = text.indexOf(`UPDATE ONLY "public"."child" SET "parent_id" = '2' WHERE "id" = '10';`)
    const deleteParent = text.indexOf(`DELETE FROM ONLY "public"."parent" WHERE "id" = '1';`)
    expect(update).toBeGreaterThan(0)
    expect(update).toBeLessThan(deleteParent)
    expect(changes).toEqual([
      {
        table: 'public.child',
        inserted: 0,
        updated: 1,
        deleted: 1,
      },
      {
        table: 'public.parent',
        inserted: 0,
        updated: 0,
        deleted: 1,
      },
    ])
  })

  it('writes identity columns and sequences', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`CREATE TABLE item (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text);`)
    await current.exec(`INSERT INTO item (name) VALUES ('a'), ('b')`)

    const { text } = await roundTrip(baseline, current)

    expect(text).toContain(`INSERT INTO "public"."item" ("id", "name") OVERRIDING SYSTEM VALUE VALUES ('1', 'a');`)
    expect(text).toContain(`SET CONSTRAINTS ALL IMMEDIATE;\nSELECT pg_catalog.setval('"public"."item_id_seq"', 2, true);`)
  })

  it('refuses to overwrite an existing file without force', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`CREATE TABLE item (id int PRIMARY KEY);`)
    const plan = await compare(baseline, current)
    const file = join(await dirs.create('exists'), 'delta.sql')
    await writeDeltaFile({
      plan,
      current,
      header: HEADER,
      file,
      force: false,
    })

    await expect(writeDeltaFile({
      plan,
      current,
      header: HEADER,
      file,
      force: false,
    })).rejects.toMatchObject({ code: 'FILE_EXISTS' })
    await expect(writeDeltaFile({
      plan,
      current,
      header: HEADER,
      file,
      force: true,
    })).resolves.toMatchObject({ statementCount: 0 })
    if (process.platform !== 'win32') {
      expect((await stat(file)).mode & 0o777).toBe(0o600)
    }
  })

  it('orders self references through a unique non-key column', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE TABLE node (id int PRIMARY KEY, code text UNIQUE, parent_code text REFERENCES node (code));`)
    await current.exec(`INSERT INTO node VALUES (1, 'c', NULL), (2, 'b', 'c'), (3, 'a', 'b')`)

    const { text } = await roundTrip(baseline, current)

    expect(text).not.toContain('session_replication_role = replica')
    const inserted = [
      ...text.matchAll(/INSERT INTO "public"."node" \("code", "id", "parent_code"\) VALUES \('(\w)'/g),
    ].map(match => match[1])
    expect(inserted).toEqual(['c', 'b', 'a'])
  })

  it('moves a child from a deleted to a new parent in two steps through a nullable column', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE TABLE parent (id int PRIMARY KEY);
      CREATE TABLE child (id int PRIMARY KEY, parent_id int REFERENCES parent ON DELETE CASCADE, note text);
      INSERT INTO parent VALUES (1);
      INSERT INTO child VALUES (10, 1, 'a');`)
    await current.exec(`
      INSERT INTO parent VALUES (2);
      UPDATE child SET parent_id = 2, note = 'b' WHERE id = 10;
      DELETE FROM parent WHERE id = 1;`)

    const { text, changes } = await roundTrip(baseline, current)

    expect(text).not.toContain('session_replication_role = replica')
    const nullOut = text.indexOf(`UPDATE ONLY "public"."child" SET "parent_id" = NULL WHERE "id" = '10';`)
    const deleteParent = text.indexOf(`DELETE FROM ONLY "public"."parent" WHERE "id" = '1';`)
    const insertParent = text.indexOf(`INSERT INTO "public"."parent" ("id") VALUES ('2');`)
    const finalUpdate = text.indexOf(`UPDATE ONLY "public"."child" SET "note" = 'b', "parent_id" = '2' WHERE "id" = '10';`)
    expect(nullOut).toBeGreaterThan(0)
    expect(nullOut).toBeLessThan(deleteParent)
    expect(deleteParent).toBeLessThan(insertParent)
    expect(insertParent).toBeLessThan(finalUpdate)
    expect(changes).toContainEqual({
      table: 'public.child',
      inserted: 0,
      updated: 1,
      deleted: 0,
    })
  })

  it('moves a row of a self-referencing table from a deleted to a new parent row in two steps', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE TABLE node (id int PRIMARY KEY, parent_id int REFERENCES node ON DELETE CASCADE);
      INSERT INTO node VALUES (1, NULL), (10, 1);`)
    await current.exec(`
      INSERT INTO node VALUES (2, NULL);
      UPDATE node SET parent_id = 2 WHERE id = 10;
      DELETE FROM node WHERE id = 1;`)

    const { text } = await roundTrip(baseline, current)

    expect(text).not.toContain('session_replication_role = replica')
    expect(text.indexOf(`UPDATE ONLY "public"."node" SET "parent_id" = NULL WHERE "id" = '10';`))
      .toBeLessThan(text.indexOf(`DELETE FROM ONLY "public"."node" WHERE "id" = '1';`))
  })

  it('runs the parent deletes without foreign-key checks when the moved column is NOT NULL', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE TABLE parent (id int PRIMARY KEY);
      CREATE TABLE child (id int PRIMARY KEY, parent_id int NOT NULL REFERENCES parent ON DELETE CASCADE);
      INSERT INTO parent VALUES (1), (3);
      INSERT INTO child VALUES (10, 1);`)
    await current.exec(`
      INSERT INTO parent VALUES (2);
      UPDATE child SET parent_id = 2 WHERE id = 10;
      DELETE FROM parent WHERE id IN (1, 3);`)

    const { text } = await roundTrip(baseline, current)

    expect(text).toContain([
      '-- rows of "public"."child" move from deleted to new rows of "public"."parent" through NOT NULL columns; session_replication_role needs superuser on a real Postgres',
      'SET LOCAL session_replication_role = replica;',
      `DELETE FROM ONLY "public"."parent" WHERE "id" = '1';`,
      `DELETE FROM ONLY "public"."parent" WHERE "id" = '3';`,
      'SET LOCAL session_replication_role = origin;',
    ].join('\n'))
    expect(text).not.toContain('= NULL')
  })

  it('runs deletes of a self-referencing table without foreign-key checks when the moved column is NOT NULL', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE TABLE node (id int PRIMARY KEY, parent_id int NOT NULL REFERENCES node ON DELETE CASCADE);
      INSERT INTO node VALUES (1, 1), (10, 1);`)
    await current.exec(`
      INSERT INTO node VALUES (2, 2);
      UPDATE node SET parent_id = 2 WHERE id = 10;
      DELETE FROM node WHERE id = 1;`)

    const { text } = await roundTrip(baseline, current)

    expect(text).toContain([
      '-- rows of "public"."node" move from deleted to new rows of "public"."node" through NOT NULL columns; session_replication_role needs superuser on a real Postgres',
      'SET LOCAL session_replication_role = replica;',
      `DELETE FROM ONLY "public"."node" WHERE "id" = '1';`,
      'SET LOCAL session_replication_role = origin;',
    ].join('\n'))
  })

  it('keeps the cycle comment on one line for identifiers with newlines', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE TABLE "x
SELECT 1; --" (id int PRIMARY KEY, y_id int);
      CREATE TABLE y (id int PRIMARY KEY, x_id int REFERENCES "x
SELECT 1; --");
      ALTER TABLE "x
SELECT 1; --" ADD FOREIGN KEY (y_id) REFERENCES y;`)
    await current.exec(`
      SET session_replication_role = replica;
      INSERT INTO "x
SELECT 1; --" VALUES (1, 1);
      INSERT INTO y VALUES (1, 1);
      SET session_replication_role = origin;`)

    const { text } = await roundTrip(baseline, current)

    const comment = text.split('\n').find(line => line.startsWith('-- foreign-key cycle'))
    expect(comment).toBe('-- foreign-key cycle: "public"."x SELECT 1; --", "public"."y"; session_replication_role needs superuser on a real Postgres')
  })

  it('names only moves to new rows as such in a mixed NOT NULL move', { timeout: TIMEOUT_MS }, async () => {
    const { baseline, current } = await pair(`
      CREATE TABLE pa (id int PRIMARY KEY);
      CREATE TABLE pb (id int PRIMARY KEY);
      CREATE TABLE child (id int PRIMARY KEY, a_id int NOT NULL REFERENCES pa, b_id int NOT NULL REFERENCES pb);
      INSERT INTO pa VALUES (1);
      INSERT INTO pb VALUES (1), (3);
      INSERT INTO child VALUES (10, 1, 1);`)
    await current.exec(`
      INSERT INTO pa VALUES (2);
      UPDATE child SET a_id = 2, b_id = 3 WHERE id = 10;
      DELETE FROM pa WHERE id = 1;
      DELETE FROM pb WHERE id = 1;`)

    const { text } = await roundTrip(baseline, current)

    expect(text).toContain('-- rows of "public"."child" move from deleted to new rows of "public"."pa" through NOT NULL columns; session_replication_role')
    expect(text).toContain('-- rows of "public"."child" leave deleted rows of "public"."pb" through NOT NULL columns but are updated after the inserts; session_replication_role')
  })
})
