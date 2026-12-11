import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPGlite } from '../../../src/database/index.ts'
import { tempDirs } from '../home/helpers.ts'
import { applyTo, deltaText, fingerprintData } from './deltaHelpers.ts'

const TIMEOUT_MS = 120_000

const SCHEMA = `
  CREATE TYPE mood AS ENUM ('happy', 'sad', 'it''s complicated');
  CREATE TABLE typed (
    id int PRIMARY KEY,
    t text, j json, jb jsonb, b bytea, ia int[], ta text[], n numeric, f float8, r real, bo bool,
    d date, ts timestamp, tz timestamptz, iv interval, u uuid, m mood
  );
  CREATE TABLE typed_key (k uuid, at timestamptz, n numeric, v text, PRIMARY KEY (k, at, n));
  INSERT INTO typed (id) VALUES (1);
  INSERT INTO typed VALUES (6, 'x', '1', '1', '\\x01', '{1}', '{a}', 1, 1, 1, true, '2026-01-01', '2026-01-01', '2026-01-01', '1 day', 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', 'happy');
  INSERT INTO typed_key VALUES ('00000000-0000-0000-0000-000000000001', '2026-01-01 00:00:00+00', 1.50, 'old');`

const ROWS = `
  INSERT INTO typed VALUES
    (2, E'quote '' double " back\\\\slash\\nnew line\\ttab\\r\\nCRLF; -- not a comment $$ dollar',
     '{"a": [1, 2.50, null], "b": "x\\"y", "k": 1, "k": 2}', '{"nested": {"emoji": "日本", "n": 1e3}}',
     '\\x00ff5c27', '{1,NULL,-3}', '{"a b","c,d","e\\"f",NULL,"NULL",""}',
     '12345678901234567890.123456789000', 1.0000000000000002, 3.4028235e38, true,
     '0001-01-01 BC', '2026-02-28 23:59:59.999999', '2026-03-29 01:30:00.123+05:45', '1 year 2 mons -3 days 04:05:06.789',
     'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', 'it''s complicated'),
    (3, '', '[]', '{}', '\\x', '{}', '{}', 'NaN', 'Infinity', '-Infinity', false,
     'infinity', '-infinity', 'infinity', '0', '00000000-0000-0000-0000-000000000000', 'happy'),
    (4, NULL, 'null', 'null', NULL, NULL, NULL, -0.0, -0.0, 'NaN', NULL,
     NULL, NULL, NULL, '-178000000 years', NULL, NULL),
    (5, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
  UPDATE typed SET t = NULL, j = NULL, jb = NULL, b = NULL, ia = NULL, ta = NULL, n = NULL, f = NULL, r = NULL, bo = NULL,
    d = NULL, ts = NULL, tz = NULL, iv = NULL, u = NULL, m = NULL WHERE id = 6;
  UPDATE typed SET t = E'line\\nbreak', jb = '{"x": [true, false]}', b = '\\xdeadbeef', n = 0.1, f = 1e-300,
    d = '2026-11-28', ts = '2000-01-01', tz = '1970-01-01 00:00:00+00', iv = '-1 microseconds', m = 'sad', ia = '{{1,2},{3,4}}'
    WHERE id = 1;
  UPDATE typed_key SET v = E'new\\\\value' WHERE n = 1.5;
  INSERT INTO typed_key VALUES ('ffffffff-ffff-ffff-ffff-ffffffffffff', '2026-01-01 05:00:00+05', 1.5, NULL);`

const dirs = tempDirs('transfer-delta-types')
let baseline: PGlite
let current: PGlite

beforeAll(async () => {
  baseline = (await createPGlite()).pglite
  current = (await createPGlite()).pglite
})

afterAll(async () => {
  await baseline.close()
  await current.close()
  await dirs.cleanup()
})

describe('delta type round trip', { timeout: TIMEOUT_MS }, () => {
  it('reproduces every type, with NULL in each column', async () => {
    await baseline.exec(SCHEMA)
    await current.exec(`${SCHEMA} ${ROWS}`)

    const delta = await deltaText(baseline, current)
    await applyTo(baseline, delta, await dirs.create('types'))

    expect(await fingerprintData(baseline)).toEqual(await fingerprintData(current))
    const select = 'SELECT * FROM typed ORDER BY id'
    expect((await baseline.query(select)).rows).toEqual((await current.query(select)).rows)
    const allNull = 'SELECT id FROM typed t WHERE num_nulls(t.t, t.j, t.jb, t.b, t.ia, t.ta, t.n, t.f, t.r, t.bo, t.d, t.ts, t.tz, t.iv, t.u, t.m) = 16 ORDER BY id'
    expect((await baseline.query(allNull)).rows).toEqual([
      { id: 5 },
      { id: 6 },
    ])
    expect((await baseline.query<{ k: string, v: string | null }>('SELECT k::text, v FROM typed_key ORDER BY k')).rows).toEqual([
      { k: '00000000-0000-0000-0000-000000000001', v: 'new\\value' },
      { k: 'ffffffff-ffff-ffff-ffff-ffffffffffff', v: null },
    ])
  })
})
