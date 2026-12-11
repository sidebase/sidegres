import type { WireClient } from '../../helpers/wire.ts'
import { Buffer } from 'node:buffer'
import { describe, expect, it, vi } from 'vitest'
import { MAX_SCANNED_SQL } from '../../../src/database/sessionSettings.ts'
import { silentLogger } from '../../../src/logger.ts'
import { closeStatement, simpleQuery, sync } from '../../../src/protocol/index.ts'
import { startTestServer, waitForStatus } from '../../helpers/server.ts'
import { bindAndExecute, WireClient as Client, parse } from '../../helpers/wire.ts'
import { useTestServer } from './context.ts'

const SETTINGS_SQL = `SELECT current_setting('search_path'), current_setting('TimeZone'), current_user::text, current_setting('app.tenant', true), current_setting('statement_timeout')`

async function settings(client: WireClient) {
  const result = await client.query(SETTINGS_SQL)
  expect(result.errors).toEqual([])
  return result.rows[0]
}

describe('server: session settings per connection (one PGlite session underneath)', () => {
  const { server, connect } = useTestServer()

  it('keeps a custom setting set next to a function call when another connection takes the session', async () => {
    const a = await connect()
    const b = await connect()
    expect((await a.query(`CREATE FUNCTION d05_noop() RETURNS int LANGUAGE sql AS 'SELECT 1'; SET app.d05_tenant = 'A'; SELECT d05_noop()`)).errors).toEqual([])
    expect((await b.query(`SELECT current_setting('app.d05_tenant', true)`)).rows).toEqual([
      [''],
    ])
    expect((await a.query(`SELECT current_setting('app.d05_tenant')`)).rows).toEqual([
      ['A'],
    ])
    await a.query('DROP FUNCTION d05_noop()')
  })

  it('resets the session after SQL too long to scan, so a custom setting in it does not reach another connection', async () => {
    const a = await connect()
    const b = await connect()
    expect((await a.query(`SET app.unscanned = 'A'; /* ${'x'.repeat(MAX_SCANNED_SQL)} */`)).errors).toEqual([])
    expect((await b.query(`SELECT coalesce(current_setting('app.unscanned', true), '')`)).rows).toEqual([
      [''],
    ])
  })

  it('keeps custom settings named like special forms (role.x, names.x, schema.x) per connection', async () => {
    const a = await connect()
    const b = await connect()
    expect((await a.query(`SET role.r12 = 'A'; SET names.r12 = 'B'; SET schema.r12 = 'C'`)).errors).toEqual([])
    expect((await b.query(`SELECT coalesce(current_setting('role.r12', true), ''), coalesce(current_setting('names.r12', true), ''), coalesce(current_setting('schema.r12', true), '')`)).rows).toEqual([
      ['', '', ''],
    ])
    expect((await a.query(`SELECT current_setting('role.r12'), current_setting('names.r12'), current_setting('schema.r12')`)).rows).toEqual([
      ['A', 'B', 'C'],
    ])
  })

  it('keeps custom settings named like modifiers (local.x, session.x, "local".x) per connection', async () => {
    const a = await connect()
    const b = await connect()
    expect((await a.query(`SET local.r13 = 'a1'; SET session.r13 = 's1'; SET "local".r13q = 'q1'`)).errors).toEqual([])
    expect((await b.query(`SELECT coalesce(current_setting('local.r13', true), ''), coalesce(current_setting('session.r13', true), ''), coalesce(current_setting('local.r13q', true), '')`)).rows).toEqual([
      ['', '', ''],
    ])
    expect((await a.query(`SELECT current_setting('local.r13'), current_setting('session.r13'), current_setting('local.r13q')`)).rows).toEqual([
      ['a1', 's1', 'q1'],
    ])
  })

  it('keeps tracking a statement that changes settings after a failed re-Parse under its name', async () => {
    const a = await connect()
    const b = await connect()
    expect((await a.send(Buffer.concat([
      parse('r14s1', `SET app.r14reparse = 'leak'`),
      sync(),
    ]))).errors).toEqual([])
    // Fails: the name is taken. The SET statement stays prepared.
    expect((await a.send(Buffer.concat([
      parse('r14s1', 'SELECT 1'),
      sync(),
    ]))).errors).toEqual([`prepared statement "c${a.processId}_r14s1" already exists`])
    await b.query('SELECT 1')
    expect((await a.send(Buffer.concat([
      bindAndExecute('r14s1'),
      sync(),
    ]))).errors).toEqual([])
    expect((await b.query(`SELECT coalesce(current_setting('app.r14reparse', true), '')`)).rows).toEqual([
      [''],
    ])
    expect((await a.query(`SELECT current_setting('app.r14reparse')`)).rows).toEqual([
      ['leak'],
    ])
  })

  it('keeps a statement past the registry fail-closed after a failed re-Parse under its name once room frees', { timeout: 60_000 }, async () => {
    const a = await connect()
    const b = await connect()
    const fill = Array.from({ length: 4100 }, (_, index) => parse(`r14g${index}`, `SET app.r14g${index % 20} = '1'`))
    expect((await a.send(Buffer.concat([
      ...fill,
      sync(),
    ]))).errors).toEqual([])
    // Past the registry: kept by name only.
    expect((await a.send(Buffer.concat([
      parse('r14s2', `SELECT set_config('app.r14z', 'leak', false)`),
      sync(),
    ]))).errors).toEqual([])
    const closes = Array.from({ length: 10 }, (_, index) => closeStatement(`r14g${index}`))
    expect((await a.send(Buffer.concat([
      ...closes,
      sync(),
    ]))).errors).toEqual([])
    // Room again; this re-Parse fails and must not narrow what r14s2 may change.
    expect((await a.send(Buffer.concat([
      parse('r14s2', `SET app.r14y = '1'`),
      sync(),
    ]))).errors).toEqual([`prepared statement "c${a.processId}_r14s2" already exists`])
    await b.query('SELECT 1')
    expect((await a.send(Buffer.concat([
      bindAndExecute('r14s2'),
      sync(),
    ]))).errors).toEqual([])
    expect((await b.query(`SELECT coalesce(current_setting('app.r14z', true), '')`)).rows).toEqual([
      [''],
    ])
  })

  it('resets the session after a statement that changes settings when the statement registry is full', { timeout: 60_000 }, async () => {
    const a = await connect()
    const b = await connect()
    const fill = Array.from({ length: 4100 }, (_, index) => parse(`r13f${index}`, `SET app.r13f${index % 50} = '1'`))
    expect((await a.send(Buffer.concat([
      ...fill,
      sync(),
    ]))).errors).toEqual([])
    expect((await a.send(Buffer.concat([
      parse('r13u', `SELECT set_config('app.' || 'r13u', 'leak', false)`),
      sync(),
    ]))).errors).toEqual([])
    await b.query('SELECT 1')
    expect((await a.send(Buffer.concat([
      bindAndExecute('r13u'),
      sync(),
    ]))).errors).toEqual([])
    // Unscanned, like SQL over 1 MB: B gets a reset session (and A loses the name no snapshot lists).
    expect((await b.query(`SELECT coalesce(current_setting('app.r13u', true), '')`)).rows).toEqual([
      [''],
    ])
  })

  it('resets the session after more custom setting names than it tracks', { timeout: 30_000 }, async () => {
    const own = await startTestServer({ logger: silentLogger })
    try {
      const a = await Client.connect(own.port)
      const b = await Client.connect(own.port)
      // With a DO block: which settings changed is unknown, so the snapshot reads the registered names only.
      const sets = `${Array.from({ length: 260 }, (_, index) => `SET app.r12_n${index} = 'A'`).join('; ')}; DO $$ BEGIN END $$`
      expect((await a.query(sets)).errors).toEqual([])
      expect((await b.query(`SELECT coalesce(current_setting('app.r12_n259', true), '')`)).rows).toEqual([
        [''],
      ])
      a.close()
      b.close()
    }
    finally {
      await own.close()
    }
  })

  it('keeps settings of concurrently open connections apart, and gives each its own back', async () => {
    const a = await connect()
    const b = await connect()
    const defaults = await settings(b) ?? []
    expect((await a.query(`CREATE SCHEMA IF NOT EXISTS tenant_a; CREATE ROLE tenant_role`)).errors).toEqual([])
    expect((await a.query(`SET search_path = tenant_a, public; SET TimeZone = 'Asia/Tokyo'; SET ROLE tenant_role; SET app.tenant = 'A'; SELECT set_config('statement_timeout', '1234', false)`)).errors).toEqual([])
    const own = [
      'tenant_a, public',
      'Asia/Tokyo',
      'tenant_role',
      'A',
      '1234ms',
    ]
    for (let round = 0; round < 3; round++) {
      expect(await settings(b)).toEqual(defaults.map(value => value === null
        ? ''
        : value))
      expect(await settings(a)).toEqual(own)
    }
    // B's own change does not reach A either.
    await b.query(`SET TimeZone = 'Europe/Berlin'`)
    expect(await settings(a)).toEqual(own)
    expect((await settings(b))?.[1]).toBe('Europe/Berlin')
    await a.query('RESET ROLE')
    await b.query('DROP ROLE tenant_role; DROP SCHEMA tenant_a')
  })

  it('a named statement that changes settings counts each time it runs', async () => {
    const a = await connect()
    const b = await connect()
    expect((await a.send(Buffer.concat([
      parse('tenant', `SELECT set_config('app.tenant', 'from-statement', false)`),
      sync(),
    ]))).errors).toEqual([])
    await b.query('SELECT 1')
    expect((await a.send(Buffer.concat([
      bindAndExecute('tenant'),
      sync(),
    ]))).errors).toEqual([])
    expect((await settings(b))?.[3]).toBe('')
    expect((await settings(a))?.[3]).toBe('from-statement')
  })

  // Pools send DISCARD ALL between clients (PgBouncer's server_reset_query).
  it.each([
    'DISCARD ALL',
    'RESET ALL',
    'RESET SESSION AUTHORIZATION',
    'SET SESSION AUTHORIZATION DEFAULT',
    // Not alone: only the settings read afterwards know.
    'SELECT 1; RESET SESSION AUTHORIZATION',
  ])('%s gives a fresh session\'s settings, which stay usable after another connection with a temp table closes', async (reset) => {
    const a = await connect()
    const defaults = await settings(a)
    expect((await a.query(`SET search_path = pg_catalog; SET TimeZone = 'Asia/Tokyo'`)).errors).toEqual([])
    expect((await a.query(reset)).errors).toEqual([])
    const c = await connect()
    expect((await c.query('CREATE TEMP TABLE reset_tc (a int)')).errors).toEqual([])
    c.close()
    await waitForStatus(server(), (status) => {
      expect(status.connections.some(connection => connection.id === c.processId)).toBe(false)
    })
    for (let round = 0; round < 2; round++) {
      expect((await a.query('SELECT current_user::text')).rows).toEqual([
        ['postgres'],
      ])
    }
    const fresh = await connect()
    expect(await settings(fresh)).toEqual(defaults)
    if (reset === 'DISCARD ALL' || reset === 'RESET ALL') {
      expect(await settings(a)).toEqual(defaults)
      // Off in a fresh in-memory session; Postgres's default is on.
      const syncCommit = 'SELECT current_setting(\'synchronous_commit\')'
      expect((await a.query(syncCommit)).rows).toEqual((await fresh.query(syncCommit)).rows)
    }
  })

  it.each([
    'RESET synchronous_commit',
    'SET synchronous_commit TO DEFAULT',
  ])('%s gives a new connection\'s value, here and after a handover', async (reset) => {
    const syncCommit = 'SELECT current_setting(\'synchronous_commit\')'
    const a = await connect()
    const b = await connect()
    // Off in a fresh in-memory session; Postgres's default is on.
    const fresh = (await b.query(syncCommit)).rows
    expect(fresh).toEqual([
      ['off'],
    ])
    expect((await a.query('SET synchronous_commit = on')).errors).toEqual([])
    expect((await a.query(reset)).errors).toEqual([])
    expect((await a.query(syncCommit)).rows).toEqual(fresh)
    expect((await b.query(syncCommit)).rows).toEqual(fresh)
    expect((await a.query(syncCommit)).rows).toEqual(fresh)
  })

  it('a closing connection resets only its own settings', async () => {
    const a = await connect()
    const b = await connect()
    await b.query(`SET TimeZone = 'Asia/Tokyo'`)
    await a.query(`SET TimeZone = 'Europe/Berlin'`)
    a.close()
    await waitForStatus(server(), (status) => {
      expect(status.connections.some(connection => connection.id === a.processId)).toBe(false)
    })
    expect((await settings(b))?.[1]).toBe('Asia/Tokyo')
    const c = await connect()
    expect((await settings(c))?.[1]).toBe('UTC')
  })

  it('a borrowed transaction runs with the owner\'s settings', async () => {
    const a = await connect()
    const b = await connect()
    await a.query(`SET app.tenant = 'owner'`)
    await a.query('BEGIN')
    await a.query(`INSERT INTO users (name) VALUES ('a')`)
    expect((await b.query(`SELECT current_setting('app.tenant', true)`)).rows).toEqual([
      ['owner'],
    ])
    await a.query('COMMIT')
    expect((await settings(b))?.[3]).toBe('')
  })
})

describe('server: restoring session settings', () => {
  it('restores a superuser-only setting set before SET ROLE, then the role', async () => {
    const server = await startTestServer({ logger: silentLogger })
    try {
      const a = await Client.connect(server.port)
      const b = await Client.connect(server.port)
      await a.query(`CREATE ROLE limited_role; SET session_replication_role = replica; SET ROLE limited_role`)
      for (let round = 0; round < 2; round++) {
        expect((await b.query(`SELECT current_user::text, current_setting('session_replication_role')`)).rows).toEqual([
          ['postgres', 'origin'],
        ])
        expect((await a.query(`SELECT current_user::text, current_setting('session_replication_role')`)).rows).toEqual([
          ['limited_role', 'replica'],
        ])
      }
      await a.query('RESET ROLE; RESET session_replication_role; DROP ROLE limited_role')
      a.close()
      b.close()
    }
    finally {
      await server.close()
    }
  })

  it('escapes control characters of a role it cannot restore in its warning', async () => {
    const warnings: string[] = []
    const server = await startTestServer({
      logger: {
        ...silentLogger,
        warn: (...args: unknown[]) => {
          warnings.push(args.map(String).join(' '))
        },
      },
    })
    try {
      const a = await Client.connect(server.port)
      const b = await Client.connect(server.port)
      await a.query(`CREATE ROLE U&"bad\\001B[2Jrole"; SET ROLE U&"bad\\001B[2Jrole"`)
      expect((await b.query(`DROP ROLE U&"bad\\001B[2Jrole"`)).errors).toEqual([])
      expect((await a.query('SELECT 1')).errors).toHaveLength(1)
      const warning = warnings.find(line => line.includes('could not restore its role'))
      expect(warning).toContain('bad\\u001b[2Jrole')
      expect(warning).not.toContain('\u001B')
      a.close()
      b.close()
    }
    finally {
      await server.close()
    }
  })

  it('fails a connection whose role it cannot restore instead of running it as the superuser', async () => {
    const server = await startTestServer({ logger: silentLogger })
    try {
      const a = await Client.connect(server.port)
      const b = await Client.connect(server.port)
      await a.query(`CREATE ROLE dropped_role; SET ROLE dropped_role; SET TimeZone = 'Asia/Tokyo'; PREPARE lost_plan AS SELECT 1`)
      expect((await b.query('DROP ROLE dropped_role')).errors).toEqual([])
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await a.query(`SELECT current_user::text`)
        expect(result.rows).toEqual([])
        expect(result.errors).toEqual(['could not restore the role dropped_role of this connection (dropped?); reconnect'])
      }
      expect(a.errorCodes.slice(-2)).toEqual(['28000', '28000'])
      // Closing still removes what it left in the session.
      a.close()
      await vi.waitFor(async () => expect((await b.query(`SELECT count(*) FROM pg_prepared_statements WHERE name = 'lost_plan'`)).rows).toEqual([
        ['0'],
      ]))
      expect((await b.query(`SELECT current_user::text, current_setting('TimeZone') <> 'Asia/Tokyo'`)).rows).toEqual([
        ['postgres', 't'],
      ])
      b.close()
    }
    finally {
      await server.close()
    }
  })
})

describe('server: settings from the startup packet', () => {
  const { server, connect } = useTestServer()

  function closed(client: WireClient) {
    return new Promise<void>((resolve) => {
      if (client.socket.destroyed)
        resolve()
      client.socket.once('close', () => resolve())
    })
  }

  async function connectWith(params: Record<string, string>, applicationName = 'spec') {
    const client = await Client.connect(server().port, 'postgres', applicationName, params)
    return client
  }

  it('shows application_name to the connection itself', async () => {
    const a = await connectWith({}, 'ltest-conc-appname')
    const b = await connect()
    expect((await a.query(`SELECT current_setting('application_name')`)).rows).toEqual([
      ['ltest-conc-appname'],
    ])
    expect((await b.query(`SELECT current_setting('application_name')`)).rows).toEqual([
      ['spec'],
    ])
    expect((await a.query(`SELECT current_setting('application_name')`)).rows).toEqual([
      ['ltest-conc-appname'],
    ])
  })

  it('applies options and other parameters per connection across session switches', async () => {
    const a = await connectWith({ options: `-c search_path=x -c statement_timeout=5s --app.tenant=a\\ b`, TimeZone: 'UTC' })
    expect(a.parameters.TimeZone).toBe('UTC')
    const b = await connect()
    await b.query(`SET TimeZone = 'Europe/Berlin'`)
    expect(await settings(a)).toEqual(['x', 'UTC', 'postgres', 'a b', '5s'])
    expect(await settings(b)).toEqual([
      'public',
      'Europe/Berlin',
      'postgres',
      '',
      '0',
    ])
    expect(await settings(a)).toEqual(['x', 'UTC', 'postgres', 'a b', '5s'])
  })

  it('returns to the startup values on RESET', async () => {
    const a = await connectWith({ options: '-c search_path=x -c statement_timeout=5s' })
    await a.query(`SET search_path = y; SET statement_timeout = '1s'`)
    await a.query('RESET search_path')
    expect((await a.query(`SELECT current_setting('search_path'), current_setting('statement_timeout')`)).rows).toEqual([
      ['x', '1s'],
    ])
    await a.query('RESET ALL')
    const b = await connect()
    await b.query('SELECT 1')
    expect((await a.query(`SELECT current_setting('search_path'), current_setting('statement_timeout')`)).rows).toEqual([
      ['x', '5s'],
    ])
  })

  it('returns to the startup values on RESET inside a transaction, undone by ROLLBACK', async () => {
    const a = await connectWith({ options: '-c search_path=x -c statement_timeout=5s' })
    const b = await connect()
    const current = async () => (await a.query(`SELECT current_setting('search_path'), current_setting('statement_timeout')`)).rows
    await a.query('BEGIN')
    await a.query('RESET search_path')
    expect(await current()).toEqual([
      ['x', '5s'],
    ])
    await a.query('COMMIT')
    await b.query('SELECT 1')
    expect(await current()).toEqual([
      ['x', '5s'],
    ])

    await a.query(`SET search_path = y; SET statement_timeout = '1s'`)
    await a.query('BEGIN')
    await a.query('RESET ALL')
    expect(await current()).toEqual([
      ['x', '5s'],
    ])
    await a.query('COMMIT')
    await b.query('SELECT 1')
    expect(await current()).toEqual([
      ['x', '5s'],
    ])

    await a.query(`SET search_path = y`)
    await a.query('BEGIN')
    await a.query('RESET search_path')
    expect(await current()).toEqual([
      ['x', '5s'],
    ])
    await a.query('ROLLBACK')
    await b.query('SELECT 1')
    expect(await current()).toEqual([
      ['y', '5s'],
    ])
  })

  it('restores startup values on RESET in a transaction without taking its snapshot', async () => {
    const a = await connectWith({ options: '-c search_path=x,"Y"', DateStyle: 'German' })
    await a.query(`SET search_path = z; SET DateStyle = 'ISO'`)
    await a.query('BEGIN')
    expect((await a.query('RESET ALL')).errors).toEqual([])
    expect((await a.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE')).errors).toEqual([])
    expect((await a.query(`SELECT current_setting('search_path'), current_setting('DateStyle'), current_setting('transaction_isolation')`)).rows).toEqual([
      ['x, "Y"', 'German, DMY', 'serializable'],
    ])
    await a.query('COMMIT')
  })

  it('times idle timeouts from the startup packet itself and keeps them from PGlite', async () => {
    const a = await connectWith({ options: '-c idle_session_timeout=90s', idle_in_transaction_session_timeout: '2min' })
    expect((await a.query('SHOW idle_session_timeout')).rows).toEqual([
      ['90s'],
    ])
    expect((await a.query('SHOW idle_in_transaction_session_timeout')).rows).toEqual([
      ['2min'],
    ])
    expect((await a.query(`SELECT current_setting('idle_session_timeout')`)).rows).toEqual([
      ['0'],
    ])
    await a.query('SET idle_session_timeout = 0')
    await a.query('RESET idle_session_timeout')
    expect((await a.query('SHOW idle_session_timeout')).rows).toEqual([
      ['90s'],
    ])
  })

  it.each([
    [
      { options: '-c max_stack_depth=2MB' },
      '0A000',
      /^max_stack_depth cannot be changed/,
    ],
    [
      { log_statement: 'all' },
      '0A000',
      /^log_statement cannot be changed/,
    ],
    [
      { options: '-c idle_session_timeout=soon' },
      '22023',
      /^invalid value for parameter "idle_session_timeout": "soon"$/,
    ],
    [
      { options: '-x' },
      '42601',
      /^invalid command-line argument for server process: -x$/,
    ],
    [
      { options: '-c search_path' },
      '42601',
      /^-c search_path requires a value$/,
    ],
  ])('refuses %j at startup like Postgres', async (params, code, message) => {
    const client = await Client.open(server().port, 'postgres', 'spec', params)
    await closed(client)
    expect(client.fatalCodes).toEqual([code])
    expect(client.errors).toEqual([
      expect.stringMatching(message),
    ])
  })

  it('ends the connection with Postgres\'s error when PGlite refuses a startup value', async () => {
    const client = await connectWith({ options: '-c statement_timeout=soon' })
    const done = closed(client)
    client.socket.write(simpleQuery('SELECT 1'))
    await done
    expect(client.fatalCodes).toEqual(['22023'])
    expect(client.errors).toEqual([
      'invalid value for parameter "statement_timeout": "soon"',
    ])
    const other = await connect()
    expect((await other.query(`SELECT current_setting('statement_timeout')`)).rows).toEqual([
      ['0'],
    ])
  })

  it.each([
    ['an advisory call with a key expression', `SELECT pg_advisory_lock(hashtext('startup'))`],
    ['an advisory call answered by the server', 'SELECT pg_advisory_lock(42)'],
    ['an idle timeout SET answered by the server', `SET idle_session_timeout = '1min'`],
    ['two refused settings', 'SELECT 1'],
  ])('ends the connection with Postgres\'s error for %s first', async (_name, sql) => {
    const logger = {
      ...silentLogger,
      error: vi.fn(),
      warn: vi.fn(),
    }
    const own = await startTestServer({ logger })
    try {
      const client = await Client.connect(own.port, 'postgres', 'spec', { options: '-c statement_timeout=soon -c lock_timeout=later' })
      const done = closed(client)
      client.socket.write(simpleQuery(sql))
      await done
      expect(client.fatalCodes).toEqual(['22023'])
      expect(client.errors).toEqual([
        'invalid value for parameter "statement_timeout": "soon"',
      ])
      await waitForStatus(own, status => expect(status.connections).toEqual([]))
      expect(logger.error).not.toHaveBeenCalled()
    }
    finally {
      await own.close()
    }
  })
})
