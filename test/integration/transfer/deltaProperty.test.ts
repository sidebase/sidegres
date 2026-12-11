import type { PGlite } from '@electric-sql/pglite'
import type { Random } from './deltaHelpers.ts'
import { readFile } from 'node:fs/promises'
import process from 'node:process'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPGlite } from '../../../src/database/index.ts'
import { SidegresError } from '../../../src/errors.ts'
import { silentLogger } from '../../../src/logger.ts'
import { compareDatabases, deltaExclusions, readScript } from '../../../src/transfer/index.ts'
import { tempDirs } from '../home/helpers.ts'
import { applyTo, deltaText, envInt, fingerprintData, random } from './deltaHelpers.ts'

const TIMEOUT_MS = 600_000
/** More runs: `SIDEGRES_DELTA_RUNS=200`; another start: `SIDEGRES_DELTA_SEED=…`. */
const RUNS = envInt('SIDEGRES_DELTA_RUNS', 25)
const FIRST_SEED = envInt('SIDEGRES_DELTA_SEED', 1)
const OPS_PER_RUN = 40

const SCHEMA = `
  CREATE TABLE parent (id serial PRIMARY KEY, name text, score int);
  CREATE TABLE child (id serial PRIMARY KEY, parent_id int REFERENCES parent ON DELETE CASCADE, note text);
  CREATE TABLE node (id int PRIMARY KEY, parent_id int REFERENCES node ON DELETE SET NULL, label text);
  CREATE TABLE ca (id int PRIMARY KEY, cb_id int, v text);
  CREATE TABLE cb (id int PRIMARY KEY, ca_id int REFERENCES ca ON DELETE SET NULL, v text);
  ALTER TABLE ca ADD FOREIGN KEY (cb_id) REFERENCES cb ON DELETE SET NULL;
  CREATE TABLE pair (a text, b int, v text, PRIMARY KEY (a, b));
  CREATE TABLE log (msg text, n int);
  INSERT INTO parent (name, score) VALUES ('one', 1), ('two', 2), ('three', NULL);
  INSERT INTO child (parent_id, note) VALUES (1, 'a'), (1, 'b'), (2, NULL);
  INSERT INTO node VALUES (1, NULL, 'root'), (2, 1, 'left'), (3, 1, 'right'), (4, 2, 'leaf');
  INSERT INTO ca VALUES (1, NULL, 'a1');
  INSERT INTO cb VALUES (1, 1, 'b1');
  UPDATE ca SET cb_id = 1 WHERE id = 1;
  INSERT INTO pair VALUES ('x', 1, 'p'), ('y', 2, 'q');
  INSERT INTO log VALUES ('dup', 1), ('dup', 1), ('single', NULL);`

const ALPHABET = [
  'a',
  'b',
  'Z',
  ' ',
  '\'',
  '"',
  '\\',
  '\n',
  '\r\n',
  ';',
  '--',
  'é',
  '日',
  '$$',
  '\t',
]

const dirs = tempDirs('transfer-delta-property')
let baseline: PGlite
let current: PGlite
let dir: string

beforeAll(async () => {
  baseline = (await createPGlite()).pglite
  current = (await createPGlite()).pglite
  dir = await dirs.create('runs')
})

afterAll(async () => {
  await baseline.close()
  await current.close()
  await dirs.cleanup()
})

function text(rng: Random) {
  if (rng.chance(0.1))
    return null
  return Array.from({
    length: rng.int(0, 12),
  }, () => rng.pick(ALPHABET) ?? '').join('')
}

async function ids(db: PGlite, table: string, column = 'id') {
  return (await db.query<{ id: number }>(`SELECT ${column} AS id FROM ${table} ORDER BY ${column}`)).rows.map(row => row.id)
}

async function nextId(db: PGlite, table: string) {
  return ((await db.query<{ n: number }>(`SELECT coalesce(max(id), 0) + 1 AS n FROM ${table}`)).rows[0]?.n ?? 1)
}

/** One random change; the receiver must end up identical after the delta. */
async function randomOp(db: PGlite, rng: Random) {
  const maybe = (items: number[]) => rng.chance(0.2)
    ? null
    : rng.pick(items) ?? null
  switch (rng.int(0, 15)) {
    case 0:
      await db.query('INSERT INTO parent (name, score) VALUES ($1, $2)', [
        text(rng),
        rng.chance(0.2)
          ? null
          : rng.int(-5, 1000),
      ])
      break
    case 1:
      await db.query('UPDATE parent SET name = $1, score = coalesce(score, 0) + $2 WHERE id = $3', [
        text(rng),
        rng.int(0, 3),
        rng.pick(await ids(db, 'parent')) ?? 0,
      ])
      break
    case 2:
      await db.query('DELETE FROM parent WHERE id = $1', [rng.pick(await ids(db, 'parent')) ?? 0])
      break
    case 3:
      await db.query('INSERT INTO child (parent_id, note) VALUES ($1, $2)', [
        maybe(await ids(db, 'parent')),
        text(rng),
      ])
      break
    case 4:
      await db.query('UPDATE child SET parent_id = $1 WHERE id = $2', [
        maybe(await ids(db, 'parent')),
        rng.pick(await ids(db, 'child')) ?? 0,
      ])
      break
    case 5: {
      // A child moves from a parent that is deleted to a parent that is new.
      const children = await ids(db, 'child')
      const moved = rng.pick(children)
      const { rows } = await db.query<{ id: number }>('INSERT INTO parent (name) VALUES ($1) RETURNING id', [
        text(rng),
      ])
      const old = (await db.query<{ parent_id: number | null }>('SELECT parent_id FROM child WHERE id = $1', [moved ?? 0])).rows[0]?.parent_id
      await db.query('UPDATE child SET parent_id = $1 WHERE id = $2', [rows[0]?.id ?? null, moved ?? 0])
      if (old !== null && old !== undefined)
        await db.query('DELETE FROM parent WHERE id = $1', [old])
      break
    }
    case 6:
      await db.query('DELETE FROM child WHERE id = $1', [rng.pick(await ids(db, 'child')) ?? 0])
      break
    case 7:
      await db.query('INSERT INTO node VALUES ($1, $2, $3)', [
        await nextId(db, 'node'),
        maybe(await ids(db, 'node')),
        text(rng),
      ])
      break
    case 8:
      await db.query('UPDATE node SET parent_id = $1 WHERE id = $2', [
        maybe(await ids(db, 'node')),
        rng.pick(await ids(db, 'node')) ?? 0,
      ])
      break
    case 9:
      await db.query('DELETE FROM node WHERE id = $1', [rng.pick(await ids(db, 'node')) ?? 0])
      break
    case 10: {
      const ca = await nextId(db, 'ca')
      await db.query('INSERT INTO ca VALUES ($1, $2, $3)', [
        ca,
        maybe(await ids(db, 'cb')),
        text(rng),
      ])
      const cb = await nextId(db, 'cb')
      await db.query('INSERT INTO cb VALUES ($1, $2, $3)', [
        cb,
        ca,
        text(rng),
      ])
      if (rng.chance(0.5))
        await db.query('UPDATE ca SET cb_id = $1 WHERE id = $2', [cb, ca])
      break
    }
    case 11:
      await db.query(rng.chance(0.5)
        ? 'DELETE FROM ca WHERE id = $1'
        : 'DELETE FROM cb WHERE id = $1', [
        rng.int(1, 6),
      ])
      break
    case 12:
      await db.query('INSERT INTO pair VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [
        rng.pick(['x', 'y', 'q\'z']) ?? 'x',
        rng.int(1, 4),
        text(rng),
      ])
      break
    case 13:
      await db.query(rng.chance(0.5)
        ? 'UPDATE pair SET v = $1 WHERE b = $2'
        : 'DELETE FROM pair WHERE b = $2 AND $1::text IS NOT DISTINCT FROM $1::text', [
        text(rng),
        rng.int(1, 4),
      ])
      break
    case 14:
      if (rng.chance(0.5)) {
        await db.query('INSERT INTO log SELECT msg, n FROM log ORDER BY msg, n LIMIT 1')
      }
      else {
        await db.query('INSERT INTO log VALUES ($1, $2)', [
          text(rng),
          rng.int(0, 3),
        ])
      }
      break
    default:
      await db.query(`DELETE FROM log WHERE ctid = (SELECT ctid FROM log ORDER BY msg, n LIMIT 1 OFFSET $1)`, [
        rng.int(0, 2),
      ])
  }
}

async function reset(db: PGlite) {
  await db.exec(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; ${SCHEMA}`)
}

describe('delta property', { timeout: TIMEOUT_MS }, () => {
  it(`reproduces the source after ${RUNS} seeded random runs`, async () => {
    for (let seed = FIRST_SEED; seed < FIRST_SEED + RUNS; seed++) {
      const rng = random(seed)
      let delta = ''
      try {
        await reset(baseline)
        await reset(current)
        for (let op = 0; op < OPS_PER_RUN; op++)
          await randomOp(current, rng)
        delta = await deltaText(baseline, current)
        await applyTo(baseline, delta, dir)
        expect(await fingerprintData(baseline)).toEqual(await fingerprintData(current))
      }
      catch (error) {
        throw new Error(`delta property failed for seed ${seed} (rerun with SIDEGRES_DELTA_SEED=${seed} SIDEGRES_DELTA_RUNS=1): ${error instanceof Error
          ? error.message
          : String(error)}\n--- delta ---\n${delta.slice(0, 4000)}`, { cause: error })
      }
    }
  })

  it('gives SCHEMA_MISMATCH for a schema change during capture', async () => {
    await reset(baseline)
    await reset(current)
    await current.exec('ALTER TABLE child ADD COLUMN extra int')

    await expect(compareDatabases(baseline, current, {
      excluded: deltaExclusions(),
      logger: silentLogger,
    })).rejects.toMatchObject({ code: 'SCHEMA_MISMATCH' })
  })
})

interface MoveCase {
  name: string
  schema: string
  changes: string
  wrapped: boolean
}

function CROSS(nullability: string) {
  return `
  CREATE TABLE p (id int PRIMARY KEY);
  CREATE TABLE c (id int PRIMARY KEY, p_id int ${nullability} REFERENCES p ON DELETE CASCADE);
  INSERT INTO p VALUES (1), (2);
  INSERT INTO c VALUES (10, 1);`
}
function SAME(nullability: string) {
  return `
  CREATE TABLE n (id int PRIMARY KEY, p_id int ${nullability} REFERENCES n ON DELETE CASCADE);
  INSERT INTO n VALUES (1, ${nullability === 'NOT NULL'
    ? 1
    : 'NULL'}), (2, ${nullability === 'NOT NULL'
    ? 2
    : 'NULL'}), (10, 1);`
}

const MOVES: MoveCase[] = [
  {
    name: 'cross table, nullable, to an existing parent',
    schema: CROSS(''),
    changes: 'UPDATE c SET p_id = 2 WHERE id = 10; DELETE FROM p WHERE id = 1;',
    wrapped: false,
  },
  {
    name: 'cross table, nullable, to a new parent',
    schema: CROSS(''),
    changes: 'INSERT INTO p VALUES (3); UPDATE c SET p_id = 3 WHERE id = 10; DELETE FROM p WHERE id = 1;',
    wrapped: false,
  },
  {
    name: 'cross table, NOT NULL, to an existing parent',
    schema: CROSS('NOT NULL'),
    changes: 'UPDATE c SET p_id = 2 WHERE id = 10; DELETE FROM p WHERE id = 1;',
    wrapped: false,
  },
  {
    name: 'cross table, NOT NULL, to a new parent',
    schema: CROSS('NOT NULL'),
    changes: 'INSERT INTO p VALUES (3); UPDATE c SET p_id = 3 WHERE id = 10; DELETE FROM p WHERE id = 1;',
    wrapped: true,
  },
  {
    name: 'same table, nullable, to an existing parent',
    schema: SAME(''),
    changes: 'UPDATE n SET p_id = 2 WHERE id = 10; DELETE FROM n WHERE id = 1;',
    wrapped: false,
  },
  {
    name: 'same table, nullable, to a new parent',
    schema: SAME(''),
    changes: 'INSERT INTO n VALUES (3, NULL); UPDATE n SET p_id = 3 WHERE id = 10; DELETE FROM n WHERE id = 1;',
    wrapped: false,
  },
  {
    name: 'same table, NOT NULL, to an existing parent',
    schema: SAME('NOT NULL'),
    changes: 'UPDATE n SET p_id = 2 WHERE id = 10; DELETE FROM n WHERE id = 1;',
    wrapped: false,
  },
  {
    name: 'same table, NOT NULL, to a new parent',
    schema: SAME('NOT NULL'),
    changes: 'INSERT INTO n VALUES (3, 3); UPDATE n SET p_id = 3 WHERE id = 10; DELETE FROM n WHERE id = 1;',
    wrapped: true,
  },
]

describe('delta re-pointing', { timeout: TIMEOUT_MS }, () => {
  for (const move of MOVES) {
    it(`moves a child away from a deleted parent: ${move.name}`, async () => {
      await baseline.exec(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; ${move.schema}`)
      await current.exec(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; ${move.schema} ${move.changes}`)

      const delta = await deltaText(baseline, current)
      await applyTo(baseline, delta, dir)

      expect(await fingerprintData(baseline)).toEqual(await fingerprintData(current))
      expect(delta.includes('session_replication_role = replica')).toBe(move.wrapped)
    })
  }
})

describe('delta unique-value moves (documented limitation)', { timeout: TIMEOUT_MS }, () => {
  const schema = `CREATE TABLE u (id int PRIMARY KEY, email text UNIQUE); INSERT INTO u VALUES (1, 'x'), (2, 'y');`

  async function failure(changes: string) {
    await baseline.exec(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; ${schema}`)
    await current.exec(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; ${schema} ${changes}`)
    const delta = await deltaText(baseline, current)
    const error = await applyTo(baseline, delta, dir).then(() => null, (caught: unknown) => caught)
    if (!(error instanceof SidegresError))
      throw new Error(`expected IMPORT_FAILED, got ${String(error)}`)
    return error
  }

  it('fails with IMPORT_FAILED when a new row takes a value another row gives up', async () => {
    const error = await failure(`UPDATE u SET email = 'z' WHERE id = 1; INSERT INTO u VALUES (3, 'x');`)
    expect(error.code).toBe('IMPORT_FAILED')
    expect(error.details).toMatchObject({ table: '"public"."u"' })
    expect(await baseline.query('SELECT id, email FROM u ORDER BY id')).toMatchObject({
      rows: [
        { id: 1, email: 'x' },
        { id: 2, email: 'y' },
      ],
    })
  })

  it('fails with IMPORT_FAILED when two rows swap unique values', async () => {
    const error = await failure(`UPDATE u SET email = 'tmp' WHERE id = 1; UPDATE u SET email = 'x' WHERE id = 2; UPDATE u SET email = 'y' WHERE id = 1;`)
    expect(error.code).toBe('IMPORT_FAILED')
    expect(error.details).toMatchObject({
      statement: expect.any(Number),
    })
  })
})

const NO_CYCLES = `
  CREATE TABLE parent (id serial PRIMARY KEY, name text);
  CREATE TABLE child (id serial PRIMARY KEY, parent_id int REFERENCES parent, note text);
  CREATE TABLE node (id int PRIMARY KEY, parent_id int REFERENCES node);
  INSERT INTO parent (name) VALUES ('a'), ('b');
  INSERT INTO child (parent_id, note) VALUES (1, 'x'), (2, 'y');
  INSERT INTO node VALUES (1, NULL), (2, 1);`
const NO_CYCLE_CHANGES = `
  INSERT INTO parent (name) VALUES ('c');
  INSERT INTO child (parent_id, note) VALUES (3, 'z');
  UPDATE child SET note = 'X' WHERE id = 1;
  DELETE FROM child WHERE id = 2;
  DELETE FROM parent WHERE id = 2;
  INSERT INTO node VALUES (4, NULL), (3, 4), (5, 3);`

describe('delta without cycles', { timeout: TIMEOUT_MS }, () => {
  it('has no session_replication_role and applies under a role without superuser in PGlite', async () => {
    await baseline.exec(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; ${NO_CYCLES}`)
    await current.exec(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; ${NO_CYCLES} ${NO_CYCLE_CHANGES}`)
    const delta = await deltaText(baseline, current)
    expect(delta).not.toContain('session_replication_role')

    await baseline.exec(`
      DO $$ BEGIN CREATE ROLE sidegres_app NOSUPERUSER; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      GRANT USAGE, CREATE ON SCHEMA public TO sidegres_app;
      GRANT ALL ON ALL TABLES IN SCHEMA public TO sidegres_app;
      GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO sidegres_app;
      SET ROLE sidegres_app;`)
    try {
      expect((await baseline.query<{ rolsuper: boolean }>('SELECT rolsuper FROM pg_roles WHERE rolname = current_user')).rows).toEqual([
        { rolsuper: false },
      ])
      await applyTo(baseline, delta, dir)
    }
    finally {
      await baseline.exec('RESET ROLE')
    }
    expect(await fingerprintData(baseline)).toEqual(await fingerprintData(current))
  })

  const url = process.env.SIDEGRES_TEST_PG_URL
  it.skipIf(url === undefined).each(['current', 'legacy'])('applies on a real Postgres with a normal role (%s delta)', async (version) => {
    await baseline.exec(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; ${NO_CYCLES}`)
    await current.exec(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; ${NO_CYCLES} ${NO_CYCLE_CHANGES}`)
    const delta = await deltaText(baseline, current)
    const file = await applyTo(baseline, version === 'legacy'
      ? delta.replace('SET CONSTRAINTS ALL IMMEDIATE;\n', '')
      : delta, dir)
    const schema = `sidegres_delta_${process.pid}`
    const role = `${schema}_app`
    const client = new pg.Client({ connectionString: url })
    await client.connect()
    let createdRole = false
    try {
      const fixture = NO_CYCLES.replaceAll('CREATE TABLE ', `CREATE TABLE ${schema}.`).replaceAll('INSERT INTO ', `INSERT INTO ${schema}.`).replaceAll('REFERENCES ', `REFERENCES ${schema}.`)
      await client.query(`CREATE SCHEMA ${schema}; ${fixture}`)
      const { rows } = await client.query<{ rolsuper: boolean }>('SELECT rolsuper FROM pg_roles WHERE rolname = current_user')
      if (rows[0]?.rolsuper) {
        await client.query(`CREATE ROLE ${role} NOSUPERUSER`)
        createdRole = true
        await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}; GRANT ALL ON ALL TABLES IN SCHEMA ${schema} TO ${role}; GRANT ALL ON ALL SEQUENCES IN SCHEMA ${schema} TO ${role}; SET ROLE ${role}`)
      }
      for await (const item of readScript([
        (await readFile(file, 'utf8')).replaceAll('"public".', `"${schema}".`),
      ])) {
        if (item.kind === 'statement')
          await client.query(item.sql)
      }
      await client.query('RESET ROLE')
      const onPostgres = await fingerprintData(async sql => (await client.query(sql)).rows, schema)
      expect(onPostgres).toEqual(await fingerprintData(current))
      expect(Object.keys(onPostgres)).toEqual([
        'child',
        'node',
        'parent',
        'sequence child_id_seq',
        'sequence parent_id_seq',
      ])
    }
    finally {
      await client.query(`RESET ROLE; DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {})
      if (createdRole)
        await client.query(`DROP OWNED BY ${role}; DROP ROLE IF EXISTS ${role}`).catch(() => {})
      await client.end()
    }
  })
})
