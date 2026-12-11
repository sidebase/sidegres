import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { afterFreshReset, changedSettings, defaultsReset, freshSetStatements, freshStatements, listElements, mergeSettings, messageStatement, restoreStatements, sessionEffects, switchStatements } from '../../../src/database/sessionSettings.ts'
import { simpleQuery } from '../../../src/protocol/index.ts'
import { bindAndExecute, parse } from '../../helpers/wire.ts'

describe('sessionEffects', () => {
  it.each([
    'SET search_path = x',
    'RESET ALL',
    'DISCARD ALL',
    `DO $$ BEGIN PERFORM 1; END $$`,
    'CALL my_proc()',
    `SELECT set_config('app.tenant', $1, false)`,
    `SELECT pg_catalog.set_config('search_path', '', false)`,
    'SELECT my_function(1)',
    'SELECT "myFunction"()',
    'SELECT 1; SET ROLE admin',
    'SET SESSION AUTHORIZATION someone',
  ])('may change settings: %s', (sql) => {
    expect(sessionEffects(sql).changes).toBe(true)
  })

  it.each([
    'SELECT abalance FROM pgbench_accounts WHERE aid = 5',
    'UPDATE pgbench_accounts SET abalance = abalance + 1 WHERE aid = 5',
    'INSERT INTO pgbench_history (tid, bid, aid, delta, mtime) VALUES (1, 2, 3, 4, CURRENT_TIMESTAMP)',
    `INSERT INTO "public"."User" ("id","email") VALUES ($1,$2) RETURNING "public"."User"."id"`,
    `SELECT count(*), max("id") FROM "User" WHERE "id" = ANY($1) AND "name" IN ($2, $3)`,
    `SELECT 'set_config(x)' AS text -- SET search_path`,
    `/* SET role x */ SELECT now()`,
    'CREATE TABLE t (id int PRIMARY KEY, price numeric(10, 2), CHECK (price > 0))',
    'CREATE INDEX t_idx ON t (id)',
    'CREATE UNIQUE INDEX t_idx ON t (lower(name))',
    'SELECT pg_catalog.now(), lower(x)',
    'BEGIN',
    'COMMIT',
    'SET LOCAL statement_timeout = 5',
    `SELECT set_config('app.user', $1, true)`,
    `SELECT pg_catalog.set_config('app.user', lower($1), true), 1`,
    // Delta apply.
    'ALTER TABLE public."user" DISABLE TRIGGER trg_audit',
    'ALTER TABLE t ENABLE ALWAYS TRIGGER x',
  ])('changes no setting: %s', (sql) => {
    expect(sessionEffects(sql).changes).toBe(false)
  })

  it('takes role.x, names.x and schema.x as custom settings, not the special forms', () => {
    expect(sessionEffects(`SET role.x = '1'; SET names.x = '2'; RESET schema.x; SET time.zone = '3'`).names).toEqual([
      'role.x',
      'names.x',
      'schema.x',
      'time.zone',
    ])
  })

  it('takes local.x, session.x and "local".x as custom settings, not modifiers', () => {
    expect(sessionEffects(`SET local.x = '1'; SET session.y = '2'; SET "local".z = '3'; SET "session".w = '4'; RESET session.v`).names).toEqual([
      'local.x',
      'session.y',
      'local.z',
      'session.w',
      'session.v',
    ])
    expect(sessionEffects(`SET LOCAL app.x = '1'`).names).toEqual([])
    expect(sessionEffects(`SET SESSION app.x = '1'`).names).toEqual(['app.x'])
    expect(sessionEffects(`SET LOCAL local.x = '1'`).names).toEqual([])
    expect(sessionEffects(`SET SESSION session.x = '1'`).names).toEqual(['session.x'])
  })

  it('reads as unscanned a setting name it cannot read for sure (fail closed)', () => {
    expect(sessionEffects(`SELECT set_config('app.' || 'x', '1', false)`)).toMatchObject({
      changes: true,
      known: null,
    })
    expect(sessionEffects(`SELECT set_config('app.x', '1', false)`).known).toEqual(['app.x'])
  })

  it('scans a message of many SETs in linear time', () => {
    const sql = 'set a.b = 1;'.repeat(80_000)
    const started = performance.now()
    expect(sessionEffects(sql).names).toHaveLength(80_000)
    expect(performance.now() - started).toBeLessThan(1000)
  })

  it('names the settings SET, RESET and set_config change', () => {
    expect(sessionEffects(`SET app.tenant = 'a'; SET SESSION "My".Name TO 1; RESET app.other; SELECT set_config('rls.user_id', '7', false)`).names)
      .toEqual([
        'app.tenant',
        'my.name',
        'app.other',
        'rls.user_id',
      ])
    expect(sessionEffects('SET search_path = x').names).toEqual(['search_path'])
    expect(sessionEffects('SET ROLE admin').names).toEqual(['role'])
    expect(sessionEffects('RESET SESSION AUTHORIZATION').names).toEqual(['session_authorization', 'role'])
    expect(sessionEffects(`SET TIME ZONE 'Asia/Tokyo'; SET NAMES 'LATIN1'`).names).toEqual(['timezone', 'client_encoding'])
    expect(sessionEffects('SELECT 1').names).toEqual([])
  })

  it.each([
    'RESET ALL',
    'DISCARD ALL',
    'SELECT my_function()',
    'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE',
    'SELECT set_config($1, $2, false)',
    'SET a.b = 1; DO $$ BEGIN END $$',
    'SELECT a.id FROM a JOIN b ON sneaky(a.id)',
    'EXECUTE p',
    'FETCH 1 FROM c',
    'MOVE NEXT IN c',
    'SELECT myschema.now()',
    'SELECT "my"."lower"(x)',
  ])('does not know which settings change: %s', (sql) => {
    expect(sessionEffects(sql)).toMatchObject({ changes: true, names: null })
  })

  it('does not scan SQL over the cap: any setting may change, also one no snapshot lists', () => {
    expect(sessionEffects('SET app.big = 1', 8)).toEqual({ changes: true, names: null, known: null })
    expect(sessionEffects('SET app.big = 1', 15).known).toEqual(['app.big'])
    expect(defaultsReset(`RESET ALL; ${' '.repeat(8192)}`)).toBeNull()
  })

  it('keeps the names it knows when others are unknown', () => {
    expect(sessionEffects(`SET app.tenant = 'a'; SELECT my_function(); SELECT set_config('rls.user_id', '7', false)`)).toEqual({
      changes: true,
      names: null,
      known: ['app.tenant', 'rls.user_id'],
    })
  })
})

describe('messageStatement', () => {
  it('reads the SQL of Query and Parse and the statement of Bind', () => {
    expect(messageStatement(simpleQuery('SET a.b = 1'))).toEqual({ sql: 'SET a.b = 1' })
    expect(messageStatement(parse('c1_s', 'SELECT 1'))).toEqual({ statement: 'c1_s', sql: 'SELECT 1' })
    expect(messageStatement(bindAndExecute('c1_s').subarray(0, 18))).toEqual({ bind: 'c1_s' })
    expect(messageStatement(Buffer.from([0x53, 0, 0, 0, 4]))).toBeNull()
  })
})

describe('changedSettings and restoreStatements', () => {
  const baseline = new Map([
    ['search_path', 'public'],
    ['role', 'none'],
    ['session_authorization', 'postgres'],
  ])

  it('keeps only values that differ from a fresh session; an unknown custom setting is empty there', () => {
    expect(changedSettings(new Map(baseline), baseline)).toBeNull()
    expect(changedSettings(new Map([
      ...baseline,
      ['app.tenant', ''],
    ]), baseline)).toBeNull()
    expect(changedSettings(new Map([
      ...baseline,
      ['role', 'r'],
      ['app.tenant', 'A'],
    ]), baseline)).toEqual(new Map([
      ['role', 'r'],
      ['app.tenant', 'A'],
    ]))
  })

  it('restores the other settings first (some need the superuser), then session authorization, the role, client_encoding last, with literals safe in any encoding', () => {
    const statements = restoreStatements(new Map([
      ['client_encoding', 'LATIN1'],
      ['app.x', `it's \\ ä`],
      ['role', 'r'],
      ['session_authorization', 's'],
    ]))
    expect(statements.map(statement => statement.name)).toEqual([
      'app.x',
      'session_authorization',
      'role',
      'client_encoding',
    ])
    expect(statements[0]?.sql).toBe(`SELECT pg_catalog.set_config(pg_catalog.convert_from(pg_catalog.decode('6170702e78', 'hex'), 'UTF8'), pg_catalog.convert_from(pg_catalog.decode('${Buffer.from(`it's \\ ä`).toString('hex')}', 'hex'), 'UTF8'), false)`)
  })

  it('merges a snapshot of some names into the earlier settings', () => {
    const previous = new Map([
      ['app.tenant', 'A'],
      ['timezone', 'Asia/Tokyo'],
    ])
    expect(mergeSettings(previous, new Map([
      ['timezone', 'Europe/Berlin'],
      ['search_path', 'public'],
    ]), ['timezone', 'search_path'], baseline))
      .toEqual(new Map([
        ['app.tenant', 'A'],
        ['timezone', 'Europe/Berlin'],
      ]))
    expect(mergeSettings(new Map([
      ['app.tenant', 'A'],
    ]), new Map([
      ['app.tenant', ''],
    ]), ['app.tenant'], baseline)).toBeNull()
  })

  it('switches only what differs: back to the baseline or RESET, then the target values', () => {
    const current = new Map([
      ['app.tenant', 'A'],
      ['search_path', 'x'],
      ['timezone', 'Asia/Tokyo'],
    ])
    const target = new Map([
      ['app.tenant', 'B'],
      ['timezone', 'Asia/Tokyo'],
    ])
    expect(switchStatements(current, target, baseline).map(statement => statement.sql)).toEqual([
      `SELECT pg_catalog.set_config(pg_catalog.convert_from(pg_catalog.decode('7365617263685f70617468', 'hex'), 'UTF8'), pg_catalog.convert_from(pg_catalog.decode('7075626c6963', 'hex'), 'UTF8'), false)`,
      `SELECT pg_catalog.set_config(pg_catalog.convert_from(pg_catalog.decode('6170702e74656e616e74', 'hex'), 'UTF8'), pg_catalog.convert_from(pg_catalog.decode('42', 'hex'), 'UTF8'), false)`,
    ])
    expect(switchStatements(new Map([
      ['app.tenant', 'A'],
    ]), null, baseline).map(statement => statement.sql)).toEqual(['RESET "app"."tenant"'])
    expect(switchStatements(null, null, baseline)).toEqual([])
  })

  it('sets the role again after a session authorization change', () => {
    const current = new Map([
      ['session_authorization', 's'],
      ['role', 'r'],
    ])
    const target = new Map([
      ['role', 'r'],
    ])
    expect(switchStatements(current, target, baseline).map(statement => statement.name)).toEqual(['session_authorization', 'role', 'role'])
  })

  it('switches with the baseline identity: the previous role goes back before superuser-only settings, the target role after them', () => {
    const current = new Map([
      ['session_replication_role', 'replica'],
      ['role', 'r'],
    ])
    const target = new Map([
      ['session_replication_role', 'origin'],
      ['role', 'q'],
      ['client_encoding', 'LATIN1'],
    ])
    expect(switchStatements(current, target, baseline).map(statement => statement.sql.startsWith('RESET')
      ? `reset ${statement.name}`
      : statement.name)).toEqual([
      'role',
      'session_replication_role',
      'role',
      'client_encoding',
    ])
    // Back to the role holder: role reset first, then the setting, then its role again.
    expect(switchStatements(target, current, baseline).map(statement => statement.name)).toEqual([
      'role',
      'session_replication_role',
      'role',
      'client_encoding',
    ])
    // Nothing to change: nothing sent, even with a role.
    expect(switchStatements(current, current, baseline)).toEqual([])
    // Only a target role: set after the settings.
    expect(switchStatements(null, current, baseline).map(statement => statement.name)).toEqual(['session_replication_role', 'role'])
  })
})

describe('resets to the defaults', () => {
  it.each([
    ['DISCARD ALL', 'all'],
    ['discard all;', 'all'],
    ['RESET ALL', 'settings'],
    ['RESET SESSION AUTHORIZATION', 'identity'],
    ['SET SESSION AUTHORIZATION DEFAULT', 'identity'],
    ['DISCARD TEMP', null],
    ['SELECT 1; DISCARD ALL', null],
    [`SET SESSION AUTHORIZATION 'x'`, null],
    [
      'RESET search_path',
      { setting: 'search_path' },
    ],
    [
      'SET search_path TO DEFAULT',
      { setting: 'search_path' },
    ],
    [
      'set synchronous_commit = default;',
      { setting: 'synchronous_commit' },
    ],
    ['SET search_path TO public', null],
    ['RESET ROLE', null],
    ['SET LOCAL search_path TO DEFAULT', null],
    ['RESET app.tenant', null],
  ] as const)('%s: %o', (sql, reset) => {
    expect(defaultsReset(sql)).toEqual(reset)
  })

  it('sets the fresh values back that each reset covers, and saves those', () => {
    const baseline = new Map([
      ['search_path', 'public'],
      ['session_authorization', 'postgres'],
      ['role', 'none'],
    ])
    expect(freshStatements('settings', baseline).map(statement => statement.name)).toEqual(['search_path'])
    expect(freshStatements('identity', baseline).map(statement => statement.name)).toEqual(['session_authorization', 'role'])
    expect(freshStatements('all', baseline)).toHaveLength(3)
    const settings = new Map([
      ['search_path', 'x'],
      ['role', 'admin'],
    ])
    expect(afterFreshReset('all', settings, null)).toEqual({
      settings: null,
      touched: new Set(),
    })
    expect(afterFreshReset('settings', settings, null)).toEqual({
      settings: new Map([
        ['role', 'admin'],
      ]),
      touched: new Set(['session_authorization', 'role']),
    })
    expect(freshStatements({ setting: 'search_path' }, baseline).map(statement => statement.name)).toEqual(['search_path'])
    expect(afterFreshReset({ setting: 'search_path' }, settings, new Set(['search_path', 'TimeZone']))).toEqual({
      settings: new Map([
        ['role', 'admin'],
      ]),
      touched: new Set(['TimeZone']),
    })
    expect(afterFreshReset('identity', settings, new Set(['role', 'TimeZone']))).toEqual({
      settings: new Map([
        ['search_path', 'x'],
      ]),
      touched: new Set(['TimeZone']),
    })
  })

  it('counts an empty session authorization (Postgres\'s default) as the fresh session\'s', () => {
    const baseline = new Map([
      ['session_authorization', 'postgres'],
    ])
    expect(changedSettings(new Map([
      ['session_authorization', ''],
    ]), baseline)).toBeNull()
    expect(mergeSettings(new Map([
      ['session_authorization', 'alice'],
    ]), new Map([
      ['session_authorization', ''],
    ]), ['session_authorization'], baseline)).toBeNull()
  })
})

describe('listElements', () => {
  it.each([
    [
      '"$user", public',
      ['$user', 'public'],
    ],
    [
      'x,"Y"',
      ['x', 'Y'],
    ],
    [
      '"a""b", c d',
      ['a"b', 'c d'],
    ],
  ])('splits %s', (value, elements) => {
    expect(listElements(value)).toEqual(elements)
  })

  it.each(['', '"open', 'a,,b', 'a"b'])('gives up on %j', (value) => {
    expect(listElements(value)).toBeNull()
  })
})

describe('freshSetStatements', () => {
  it('sets each value with SET, list elements one by one', () => {
    expect(freshSetStatements('all', new Map([
      ['search_path', '"$user", public'],
      ['app.x', `a\\b'c`],
      ['local_preload_libraries', '"$libdir/a", b'],
    ])).map(statement => statement.sql)).toEqual([
      `SET "search_path" TO E'$user', E'public'`,
      `SET "app"."x" TO E'a\\\\b''c'`,
      `SET "local_preload_libraries" TO E'$libdir/a', E'b'`,
    ])
  })
})
