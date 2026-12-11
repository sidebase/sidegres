import { Buffer } from 'node:buffer'
import { existsSync } from 'node:fs'
import { readdir, writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { createPGlite, Database } from '../../../src/database/index.ts'
import { MEMORY_DATA_DIR } from '../../../src/defaults.ts'
import { swapPaths } from '../../../src/home/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { DELTA_HEADER } from '../../../src/transfer/diff/DeltaWriter.ts'
import { TransferService } from '../../../src/transfer/index.ts'
import { tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('transfer-sql-import')
/** Several PGlite boots and a swap per test; slow when the whole suite runs in parallel. */
const HEAVY_TIMEOUT_MS = 90_000
const opened: Database[] = []
const fixture = join(import.meta.dirname, '../../fixtures/sql/pg_dump18-default.sql')

afterEach(async () => {
  await Promise.all(opened.splice(0).map(database => database.close()))
})

afterAll(() => dirs.cleanup())

const TYPES_SEED = `
  CREATE EXTENSION IF NOT EXISTS plpgsql;
  CREATE TYPE mood AS ENUM ('sad', 'ok', 'happy');
  CREATE TABLE typed (
    id int PRIMARY KEY,
    name text,
    amount numeric(12, 4),
    active bool,
    at timestamptz,
    doc jsonb,
    raw bytea,
    tags text[],
    nums int[],
    feeling mood,
    uid uuid
  );
  INSERT INTO typed VALUES
    (1, E'quote '' backslash \\\\ semi ; newline\\n', 1234.5678, true, '2026-01-01 12:00:00+00', '{"a": [1, 2], "b": "x;y"}', '\\x00ff5c', '{a,"b c",NULL}', '{1,2,3}', 'happy', '7d444840-9dc0-11d1-b245-5ffdce74fad2'),
    (2, NULL, -0.0001, false, NULL, 'null', '', '{}', NULL, NULL, NULL);
  CREATE TABLE child (id serial PRIMARY KEY, typed_id int REFERENCES typed (id));
  INSERT INTO child (typed_id) VALUES (1), (1), (2);
`

async function service(seed?: string, dataDir?: string) {
  const root = await dirs.create('import')
  const dir = dataDir ?? join(root, 'data')
  const instance = await createPGlite({ dataDir: dir })
  if (seed !== undefined) {
    await instance.pglite.exec(seed)
  }
  const database = new Database(instance, {
    options: { borrowAfterMs: 0, backgroundTasks: false },
    logger: silentLogger,
  })
  opened.push(database)
  const transfer = new TransferService({
    database,
    home: {
      homeDir: join(root, 'data.sidegres'),
      dataDir: dir,
    },
    logger: silentLogger,
    options: { extensions: [], synchronousCommit: false },
  })
  return { root, database, transfer }
}

function rows<T>(database: Database, sql: string) {
  return database.runInternal('transfer', () => database.withInstance(async (pglite) => {
    const result = await pglite.query<T>(sql)
    return result.rows
  }))
}

async function tableText(database: Database, table: string) {
  const result = await rows<{ line: string }>(database, `SELECT t::text AS line FROM ${table} t ORDER BY 1`)
  return result.map(row => row.line)
}

async function searchPath(database: Database) {
  const result = await rows<{ search_path: string }>(database, 'SHOW search_path')
  return result[0]?.search_path
}

async function script(root: string, name: string, content: string) {
  const file = join(root, name)
  await writeFile(file, content)
  return file
}

describe('sql import round trip', () => {
  it('exports and replace-imports common column types unchanged', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const source = await service(TYPES_SEED)
    const file = join(source.root, 'types.sql')
    await source.transfer.export({ file })

    const target = await service('CREATE TABLE stale (id int); INSERT INTO stale VALUES (1);')
    const pathBefore = await searchPath(target.database)
    const result = await target.transfer.import({ file, mode: 'replace' })
    expect(result).toMatchObject({
      operation: 'import',
      format: 'sql',
      file,
      tableCount: 2,
      rowCount: 5,
    })
    expect(result.statementCount).toBeGreaterThan(5)
    expect(await tableText(target.database, 'typed')).toEqual(await tableText(source.database, 'typed'))
    expect(await tableText(target.database, 'child')).toEqual(await tableText(source.database, 'child'))
    expect(await rows(target.database, 'SELECT to_regclass(\'stale\') AS t')).toEqual([
      { t: null },
    ])
    expect(await searchPath(target.database)).toBe(pathBefore)
    expect(await readdir(target.root)).toEqual(['data', 'data.sidegres'])
    await rows(target.database, 'INSERT INTO child (typed_id) VALUES (2)')
  })

  it('merge-imports into an empty database and resets the session', async () => {
    const source = await service(TYPES_SEED)
    const file = join(source.root, 'types.sql')
    await source.transfer.export({ file })
    const target = await service()
    const pathBefore = await searchPath(target.database)
    await expect(target.transfer.import({ file, mode: 'merge' })).resolves.toMatchObject({ tableCount: 2, rowCount: 5 })
    expect(await tableText(target.database, 'typed')).toEqual(await tableText(source.database, 'typed'))
    expect(await searchPath(target.database)).toBe(pathBefore)
    expect(target.database.lock.owner).toBeNull()
  })

  it('rolls back a merge cancelled during verification', async () => {
    const target = await service('CREATE TABLE tags (label text);')
    const file = await script(target.root, 'merge.sql', `INSERT INTO tags VALUES ('cancelled');`)
    const controller = new AbortController()
    await expect(target.transfer.import({
      file,
      mode: 'merge',
      signal: controller.signal,
      onProgress(event) {
        if (event.phase === 'verify') {
          controller.abort()
        }
      },
    })).rejects.toMatchObject({ code: 'ABORTED' })
    expect(await rows(target.database, 'SELECT * FROM tags')).toEqual([])
  })

  it('includes rows written by deferred triggers in the verified counts', async () => {
    const target = await service(`
      CREATE TABLE item (id int);
      CREATE TABLE audit (item_id int);
      CREATE FUNCTION record_item() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO audit VALUES (NEW.id);
        RETURN NEW;
      END;
      $$;
      CREATE CONSTRAINT TRIGGER item_audit AFTER INSERT ON item
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION record_item();
    `)
    const file = await script(target.root, 'merge.sql', 'INSERT INTO item VALUES (1);')

    await expect(target.transfer.import({ file, mode: 'merge' })).resolves.toMatchObject({ tableCount: 2, rowCount: 2 })
    expect(await rows(target.database, 'SELECT item_id FROM audit')).toEqual([
      { item_id: 1 },
    ])
  })
})

describe('sql import baseline', () => {
  it('saves @import after a replace unless noBaseline, never after a merge', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await service('CREATE TABLE a (id int); INSERT INTO a VALUES (1);')
    await target.transfer.import({ file: fixture, mode: 'replace', noBaseline: true })
    expect(await target.transfer.snapshotList()).toEqual([])
    await target.transfer.import({ file: fixture, mode: 'replace' })
    expect(await target.transfer.snapshotList()).toMatchObject([
      { name: '@import', origin: 'import', tableCount: 5 },
    ])
    const merge = await script(target.root, 'merge.sql', 'INSERT INTO tags (label) VALUES (\'merged\');\n')
    await target.transfer.import({ file: merge, mode: 'merge' })
    expect((await target.transfer.snapshotList()).map(snapshot => snapshot.tableCount)).toEqual([5])
    await target.transfer.snapshotRestore('@import')
    expect(await rows(target.database, 'SELECT count(*)::int AS n FROM tags WHERE label = \'merged\'')).toEqual([
      { n: 0 },
    ])
  })
})

describe('pg_dump 18 fixture import', () => {
  it('replace-imports a default-format dump with COPY blocks', async () => {
    const target = await service()
    const result = await target.transfer.import({ file: fixture, mode: 'replace' })
    expect(result).toMatchObject({ tableCount: 5 })
    expect(await rows(target.database, 'SELECT count(*)::int AS n FROM users')).toEqual([
      { n: 3 },
    ])
    expect(await rows(target.database, 'SELECT title, body FROM posts WHERE id = 3')).toEqual([
      { title: '\\. not a terminator', body: '\\.' },
    ])
    expect(await rows(target.database, 'SELECT body FROM posts WHERE id = 1')).toEqual([
      { body: 'line one\nline two\r\nwith \\N literal' },
    ])
    expect(await rows(target.database, 'SELECT label FROM tags ORDER BY id')).toEqual([
      { label: 'news' },
      { label: 'ünïcode €' },
    ])
    expect(await rows(target.database, 'SELECT post_count(1)::int AS n')).toEqual([
      { n: 2 },
    ])
    const auditCount = 'SELECT count(*)::int AS n FROM audit'
    expect(await rows(target.database, auditCount)).toEqual([
      { n: 4 },
    ])
    await rows(target.database, 'INSERT INTO tags (label) VALUES (\'rule fires\')')
    expect(await rows(target.database, auditCount)).toEqual([
      { n: 6 },
    ])
    expect(await rows(target.database, 'SELECT nextval(\'users_id_seq\')::int AS n')).toEqual([
      { n: 4 },
    ])
  })

  it('replace-imports into an in-memory server', async () => {
    const target = await service(undefined, MEMORY_DATA_DIR)
    await expect(target.transfer.import({ file: fixture, mode: 'replace' })).resolves.toMatchObject({ tableCount: 5 })
    expect(await rows(target.database, 'SELECT count(*)::int AS n FROM posts')).toEqual([
      { n: 3 },
    ])
    await rows(target.database, 'INSERT INTO tags (label) VALUES (\'x\')')
  })
})

describe('sql import failures', () => {
  const SEED = 'CREATE TABLE a (id int PRIMARY KEY); INSERT INTO a VALUES (1), (2);'

  it('rolls a merge back and reports the failing statement', async () => {
    const { root, database, transfer } = await service(SEED)
    const file = await script(root, 'bad.sql', 'BEGIN;\nINSERT INTO a VALUES (3);\nCREATE TABLE b (id int);\n-- comment\nINSERT INTO a VALUES (1);\nINSERT INTO a VALUES (4);\nCOMMIT;\n')
    const error = await transfer.import({ file, mode: 'merge' }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      code: 'IMPORT_FAILED',
      details: { statement: 4, line: 5, sql: 'INSERT INTO a VALUES (1)' },
    })
    expect(error).toHaveProperty('message', expect.stringContaining('duplicate key'))
    expect(await tableText(database, 'a')).toEqual(['(1)', '(2)'])
    expect(await rows(database, 'SELECT to_regclass(\'b\') AS t')).toEqual([
      { t: null },
    ])
    await rows(database, 'INSERT INTO a VALUES (5)')
  })

  it('keeps the old data when a replace fails', async () => {
    const { root, database, transfer } = await service(SEED)
    const file = await script(root, 'bad.sql', 'CREATE TABLE z (id int);\nSELECT * FROM missing_table;\n')
    await expect(transfer.import({ file, mode: 'replace' })).rejects.toMatchObject({
      code: 'IMPORT_FAILED',
      details: { statement: 2, line: 2 },
    })
    expect(await tableText(database, 'a')).toEqual(['(1)', '(2)'])
    expect(existsSync(swapPaths(join(root, 'data')).work)).toBe(false)
    await rows(database, 'INSERT INTO a VALUES (5)')
  })

  it('accepts a column named binary in text COPY', async () => {
    const { root, database, transfer } = await service('CREATE TABLE f (id int, "binary" text, "format binary" text);')
    const file = await script(root, 'f.sql', 'COPY public.f (id, "binary", "format binary") FROM stdin;\n1\tx\ty\n\\.\n')
    await transfer.import({ file, mode: 'merge' })
    expect(await tableText(database, 'f')).toEqual(['(1,x,y)'])
  })

  it('refuses binary COPY, ROLLBACK and --on-conflict', async () => {
    const { root, database, transfer } = await service(SEED)
    for (const sql of ['COPY BINARY a FROM stdin', 'COPY a FROM stdin WITH BINARY', 'COPY a FROM STDIN (FORMAT \'binary\')']) {
      const file = await script(root, 'old-binary.sql', `${sql};\nxx\n\\.\n`)
      await expect(transfer.import({ file, mode: 'merge' })).rejects.toMatchObject({
        message: expect.stringContaining('binary COPY'),
      })
    }
    const binary = await script(root, 'binary.sql', 'COPY a FROM stdin WITH (FORMAT binary);\nxx\n\\.\n')
    await expect(transfer.import({ file: binary, mode: 'merge' })).rejects.toMatchObject({
      code: 'IMPORT_FAILED',
      message: expect.stringContaining('binary COPY'),
    })
    const rollback = await script(root, 'rollback.sql', 'INSERT INTO a VALUES (7);\nROLLBACK;\n')
    await expect(transfer.import({ file: rollback, mode: 'merge' })).rejects.toMatchObject({
      code: 'IMPORT_FAILED',
      details: { statement: 2 },
    })
    await expect(transfer.import({ file: rollback, mode: 'merge', onConflict: 'skip' })).rejects.toMatchObject({ code: 'USAGE' })
    expect(await tableText(database, 'a')).toEqual(['(1)', '(2)'])
  })

  it('reports unsupported meta commands and missing files', async () => {
    const { root, transfer } = await service(SEED)
    const meta = await script(root, 'meta.sql', 'SELECT 1;\n\\set x 1\n')
    await expect(transfer.import({ file: meta, mode: 'merge' })).rejects.toMatchObject({
      code: 'SCRIPT_UNSUPPORTED',
      details: { line: 2 },
    })
    await expect(transfer.import({
      file: join(root, 'none.sql'),
      mode: 'merge',
    })).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' })
  })

  it('reports the applied statement count every 10000 statements', async () => {
    const { root, transfer } = await service()
    const lines = [
      'CREATE TABLE many (id int);',
      ...Array.from({ length: 20_500 }, (_, index) => `INSERT INTO many VALUES (${index});`),
    ]
    const file = await script(root, 'many.sql', `${lines.join('\n')}\n`)
    const events: Array<{ phase: string, done?: number }> = []
    await expect(transfer.import({
      file,
      mode: 'merge',
      onProgress: event => events.push(event),
    })).resolves.toMatchObject({ statementCount: 20_501, rowCount: 20_500 })
    expect(events.filter(event => event.phase === 'apply')).toEqual([
      { phase: 'apply' },
      { phase: 'apply', done: 10_000 },
      { phase: 'apply', done: 20_000 },
    ])
  })

  it('names the supported extensions for an unknown file type', async () => {
    const { root, transfer } = await service()
    await expect(transfer.import({
      file: join(root, 'data.csv'),
      mode: 'replace',
    })).rejects.toMatchObject({
      code: 'USAGE',
      message: expect.stringContaining('.sql, .dump, .tgz and .tar.gz'),
    })
  })

  it('counts partition rows once after restoring a dump script', async () => {
    const { root, transfer } = await service()
    const file = await script(root, 'partitioned.sql', [
      'CREATE TABLE events (id int) PARTITION BY RANGE (id);',
      'CREATE TABLE first_events PARTITION OF events FOR VALUES FROM (0) TO (10);',
      'CREATE TABLE later_events PARTITION OF events FOR VALUES FROM (10) TO (20);',
      'INSERT INTO events VALUES (1), (2), (11);',
    ].join('\n'))
    await expect(transfer.import({ file, mode: 'replace', noBaseline: true }))
      .resolves
      .toMatchObject({ tableCount: 3, rowCount: 3 })
  })

  it('merges COPY blocks with savepoints and keeps SAVEPOINT statements of the script', async () => {
    const { root, database, transfer } = await service(SEED)
    const file = await script(root, 'copy.sql', [
      'COPY a (id) FROM stdin;\n10\n11\n\\.',
      'SAVEPOINT s;',
      'INSERT INTO a VALUES (12);',
      'COPY a (id) FROM stdin;\n14\n\\.',
      'ROLLBACK TO SAVEPOINT s;',
      'SAVEPOINT t;',
      'INSERT INTO a VALUES (13);',
      'RELEASE SAVEPOINT t;',
      '',
    ].join('\n'))
    await expect(transfer.import({ file, mode: 'merge' })).resolves.toMatchObject({ statementCount: 8 })
    expect(await tableText(database, 'a')).toEqual(['(1)', '(10)', '(11)', '(13)', '(2)'])
  })
})

describe('sql import settings', () => {
  const settingsFixture = join(import.meta.dirname, '../../fixtures/sql/demo-settings.sql')

  async function currentTargetDate(database: Database) {
    const result = await rows<{ value: string }>(database, 'SELECT coalesce(current_setting(\'demo.target_date\', true), \'\') AS value')
    return result[0]?.value
  }

  it('applies settings during replace and merge, drops them afterwards and on rollback', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const { root, database, transfer } = await service()
    await transfer.import({
      file: settingsFixture,
      mode: 'replace',
      settings: { 'demo.target_date': '2026-01-31' },
    })
    expect(await tableText(database, 'seed_params')).toEqual(['(2026-01-31)'])
    expect(await currentTargetDate(database)).toBe('')

    await transfer.import({
      file: settingsFixture,
      mode: 'merge',
      settings: { 'demo.target_date': '2026-02-28' },
    })
    expect(await tableText(database, 'seed_params')).toEqual(['(2026-01-31)', '(2026-02-28)'])
    expect(await currentTargetDate(database)).toBe('')
    expect(database.lock.owner).toBeNull()

    const bad = await script(root, 'bad.sql', 'INSERT INTO seed_params SELECT current_setting(\'demo.target_date\', true);\nSELECT * FROM missing_table;\n')
    await expect(transfer.import({
      file: bad,
      mode: 'merge',
      settings: { 'demo.target_date': '2026-03-31' },
    })).rejects.toMatchObject({ code: 'IMPORT_FAILED' })
    expect(await tableText(database, 'seed_params')).toEqual(['(2026-01-31)', '(2026-02-28)'])
    expect(await currentTargetDate(database)).toBe('')

    const settings = { 'demo.target_date': 'x' }
    await expect(transfer.import({
      file: settingsFixture,
      mode: 'merge',
      settings: { target_date: 'x' },
    })).rejects.toMatchObject({ code: 'USAGE' })
    await expect(transfer.import({
      file: join(root, 'archive.tgz'),
      mode: 'replace',
      settings,
    })).rejects.toMatchObject({ code: 'USAGE' })
    const delta = await script(root, 'delta.sql', `${DELTA_HEADER}\n`)
    await expect(transfer.import({ file: delta, mode: 'merge', settings })).rejects.toMatchObject({ code: 'USAGE' })
    expect(await tableText(database, 'seed_params')).toEqual(['(2026-01-31)', '(2026-02-28)'])
  })
})

describe('sql import encodings and engine guards', () => {
  const latin1 = join(import.meta.dirname, '../../fixtures/sql/pg_dump18-latin1.sql')
  const sjis = join(import.meta.dirname, '../../fixtures/sql/pg_dump18-sjis.sql')
  const PEOPLE = [
    '(1,"Jürgen Müller",Köln)',
    '(2,"Ægir Ørsted",Århus)',
    '(3,Françoise,Besançon)',
    '(4,plain,)',
  ]

  async function assertAlive(database: Database) {
    expect(await rows(database, 'SELECT current_setting(\'client_encoding\') AS encoding')).toEqual([
      { encoding: 'UTF8' },
    ])
  }

  it('transcodes a LATIN1 dump with COPY blocks in merge and replace mode', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const merged = await service()
    await expect(merged.transfer.import({ file: latin1, mode: 'merge' })).resolves.toMatchObject({ tableCount: 1, rowCount: 4 })
    expect(await tableText(merged.database, 'people')).toEqual(PEOPLE)
    expect(await rows(merged.database, 'SELECT obj_description(\'people\'::regclass) AS comment')).toEqual([
      { comment: 'Grüße' },
    ])
    await assertAlive(merged.database)

    const replaced = await service('CREATE TABLE old (id int)')
    await expect(replaced.transfer.import({ file: latin1, mode: 'replace', noBaseline: true })).resolves.toMatchObject({ tableCount: 1, rowCount: 4 })
    expect(await tableText(replaced.database, 'people')).toEqual(PEOPLE)
    await assertAlive(replaced.database)
  })

  it('transcodes a SJIS dump with INSERT rows, also a trail byte that looks like a backslash', async () => {
    const { database, transfer } = await service()
    await transfer.import({ file: sjis, mode: 'merge' })
    expect(await tableText(database, 'words')).toEqual([
      '(1,日本語)',
      '(2,ｶﾀｶﾅ)',
      '(3,表示)',
      '(4,ascii)',
    ])
    await assertAlive(database)
  })

  it('transcodes EUC_KR', async () => {
    const { root, database, transfer } = await service('CREATE TABLE k (v text);')
    const file = join(root, 'euckr.sql')
    await writeFile(file, Buffer.concat([
      Buffer.from('SET client_encoding = \'EUC_KR\';\nINSERT INTO k VALUES (\''),
      Buffer.from([0xB0, 0xA1]),
      Buffer.from('\');\n'),
    ]))
    await transfer.import({ file, mode: 'merge' })
    expect(await tableText(database, 'k')).toEqual(['(가)'])
  })

  it('refuses an encoding it cannot read, COPY PROGRAM and other client encoding changes, and keeps the server alive', async () => {
    const SEED = 'CREATE TABLE a (id int PRIMARY KEY); INSERT INTO a VALUES (1), (2);'
    const { root, database, transfer } = await service(SEED)
    const cases: Array<[string, string]> = [
      ['SET client_encoding = \'MULE_INTERNAL\';\nINSERT INTO a VALUES (3);\n', 'MULE_INTERNAL'],
      // No CP949 decoder: Node's euc-kr would turn its extension characters into other text.
      ['SET client_encoding = \'UHC\';\nINSERT INTO a VALUES (3);\n', 'UHC'],
      ['INSERT INTO a VALUES (3);\ncopy (select 1) to program \'id\';\n', 'PROGRAM'],
      ['INSERT INTO a VALUES (3);\nCOPY a FROM PROGRAM \'cat\';\n', 'PROGRAM'],
      ['INSERT INTO a VALUES (3);\nSELECT set_config(\'client_encoding\', \'LATIN1\', false);\n', 'client_encoding'],
      ['INSERT INTO a VALUES (3);\nSELECT convert_to(\'é\', \'LATIN1\');\n', 'convert_to'],
      ['INSERT INTO a VALUES (3);\nCREATE SUBSCRIPTION s CONNECTION \'host=127.0.0.1\' PUBLICATION p;\n', 'subscriptions are not supported'],
      ['INSERT INTO a VALUES (3);\nCOPY a FROM stdin (ENCODING \'WIN1252\');\n4\n\\.\n', 'ENCODING "WIN1252"'],
    ]
    for (const [sql, message] of cases) {
      const file = await script(root, 'hostile.sql', sql)
      await expect(transfer.import({ file, mode: 'merge' })).rejects.toMatchObject({
        code: 'IMPORT_FAILED',
        message: expect.stringContaining(message),
      })
      expect(await tableText(database, 'a')).toEqual(['(1)', '(2)'])
    }
    await assertAlive(database)
  })

  it.each([
    [
      'spaces',
      ' '.repeat(200_000),
    ],
    [
      'newlines and tabs',
      '\n\t'.repeat(100_000),
    ],
  ])('honors a SET client_encoding whose value follows after %s longer than a read chunk', async (_name, gap) => {
    const { root, database, transfer } = await service()
    const file = join(root, 'long-set.sql')
    await writeFile(file, Buffer.from(`CREATE TABLE t (v text);\nSET client_encoding${gap}= 'LATIN1'; INSERT INTO t VALUES ('Grüße');\n`, 'latin1'))
    await transfer.import({ file, mode: 'merge' })
    expect(await tableText(database, 't')).toEqual(['(Grüße)'])
    await assertAlive(database)
  })

  it('refuses a SET client_encoding with a long comment inside instead of guessing', async () => {
    const { root, database, transfer } = await service()
    const file = join(root, 'comment-set.sql')
    await writeFile(file, Buffer.from(`CREATE TABLE t (v text);\nSET client_encoding /* ${'x'.repeat(200_000)} */ = 'LATIN1'; INSERT INTO t VALUES ('Grüße');\n`, 'latin1'))
    await expect(transfer.import({ file, mode: 'merge' })).rejects.toThrow('client_encoding "LATIN1" is not supported')
    await assertAlive(database)
  })

  it('honors a SET client_encoding that straddles the 64 KiB read chunk boundary', async () => {
    const CHUNK = 65536
    const SET = 'SET client_encoding = \'LATIN1\';\n'
    // Boundary inside the value (line split) and inside the word client_encoding.
    for (const splitAt of [
      SET.indexOf('LATIN1') + 2,
      SET.indexOf('encoding'),
    ]) {
      const { root, database, transfer } = await service()
      const head = 'CREATE TABLE t (v text);\n'
      const padding = `-- ${'x'.repeat(CHUNK - splitAt - head.length - 4)}\n`
      const prefix = head + padding
      expect(prefix.length + splitAt).toBe(CHUNK)
      const file = join(root, `split-${splitAt}.sql`)
      await writeFile(file, Buffer.concat([
        Buffer.from(prefix + SET, 'latin1'),
        Buffer.from('INSERT INTO t VALUES (\'Grüße\');\n', 'latin1'),
      ]))
      await transfer.import({ file, mode: 'merge' })
      expect(await tableText(database, 't')).toEqual(['(Grüße)'])
      await assertAlive(database)
    }
  })

  it('switches right after a SET client_encoding that shares its line with the next statement', async () => {
    const { root, database, transfer } = await service('CREATE TABLE t (v text);')
    const file = join(root, 'same-line.sql')
    await writeFile(file, Buffer.from(`SET client_encoding = 'LATIN1'; INSERT INTO t VALUES ('Grüße'); INSERT INTO t VALUES ('ä');\n`, 'latin1'))
    await transfer.import({ file, mode: 'merge' })
    expect(await tableText(database, 't')).toEqual(['(Grüße)', '(ä)'])
    await assertAlive(database)
  })

  it('refuses a client_encoding change in a delta with a delta-specific message', async () => {
    const { root, transfer } = await service()
    const file = await script(root, 'delta-encoding.sql', `${DELTA_HEADER}\nSET client_encoding = 'LATIN1';\n`)
    await expect(transfer.import({ file, mode: 'merge' })).rejects.toMatchObject({
      code: 'IMPORT_FAILED',
      message: expect.stringContaining('deltas are always UTF8'),
    })
  })
})
