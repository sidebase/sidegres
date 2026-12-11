import type { WireClient } from '../../helpers/wire.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { describe, expect, it } from 'vitest'
import { waitForStatus } from '../../helpers/server.ts'
import { useTestServer } from './context.ts'

describe('server: session objects and settings across connections', () => {
  const { server, connect } = useTestServer()

  async function closed(client: WireClient) {
    client.close()
    await waitForStatus(server(), (status) => {
      expect(status.connections.some(connection => connection.id === client.processId)).toBe(false)
    })
  }

  it('removes the SQL prepared statements of a closed connection, so the next one can use the name (pg_dump runs twice)', async () => {
    for (let run = 0; run < 2; run++) {
      const dump = await connect()
      expect((await dump.query('PREPARE getColumnACLs AS SELECT 1')).errors).toEqual([])
      await closed(dump)
    }
    const other = await connect()
    expect((await other.query(`SELECT count(*) FROM pg_prepared_statements WHERE name = 'getcolumnacls'`)).rows).toEqual([
      ['0'],
    ])
  })

  it('removes a prepared statement the connection dropped and created again in one batch', async () => {
    const a = await connect()
    await a.query('PREPARE again_plan AS SELECT 1')
    expect((await a.query('DEALLOCATE again_plan; PREPARE again_plan AS SELECT 2')).errors).toEqual([])
    await closed(a)
    const b = await connect()
    expect((await b.query('PREPARE again_plan AS SELECT 3')).errors).toEqual([])
    await b.query('DEALLOCATE again_plan')
  })

  it('still removes a prepared statement whose DEALLOCATE failed in an aborted transaction', async () => {
    const a = await connect()
    await a.query('PREPARE kept_plan AS SELECT 1')
    await a.query('BEGIN')
    await a.query('SELECT 1 / 0')
    expect((await a.query('DEALLOCATE kept_plan')).errors).toHaveLength(1)
    await a.query('ROLLBACK')
    await closed(a)
    const b = await connect()
    expect((await b.query('PREPARE kept_plan AS SELECT 2')).errors).toEqual([])
    await b.query('DEALLOCATE kept_plan')
  })

  it('drops the temporary tables and WITH HOLD cursors of a closed connection, not those of others', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('CREATE TEMP TABLE a_temp (id int); BEGIN; DECLARE a_cursor CURSOR WITH HOLD FOR SELECT 1; COMMIT')
    await b.query('CREATE TEMPORARY TABLE b_temp (id int)')
    await closed(a)
    const result = await b.query(`SELECT (SELECT count(*) FROM pg_class WHERE relname IN ('a_temp', 'b_temp') AND relpersistence = 't'), (SELECT count(*) FROM pg_cursors WHERE name = 'a_cursor')`)
    expect(result.rows).toEqual([
      ['1', '0'],
    ])
    await b.query('DROP TABLE b_temp')
  })

  it('drops the temporary tables of a closed connection that switched to a role not owning them', async () => {
    const a = await connect()
    await a.query('CREATE ROLE s2_weak')
    await a.query('CREATE TEMP TABLE s2_temp (id int)')
    expect((await a.query('SET ROLE s2_weak')).errors).toEqual([])
    await closed(a)
    const b = await connect()
    expect((await b.query(`SELECT count(*) FROM pg_class WHERE relname = 's2_temp' AND relpersistence = 't'`)).rows).toEqual([
      ['0'],
    ])
    await b.query('DROP ROLE s2_weak')
  })

  it('a connection closing with session objects leaves another connection its settings and role', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('CREATE ROLE r2_live; CREATE SCHEMA r2; GRANT USAGE, CREATE ON SCHEMA r2 TO r2_live')
    await b.query('PREPARE r2_plan AS SELECT 1')
    await a.query('SET search_path = r2; SET ROLE r2_live')
    await closed(b)
    expect((await a.query('SELECT current_setting(\'search_path\'), current_user')).rows).toEqual([
      ['r2', 'r2_live'],
    ])
    await a.query('RESET ROLE; RESET search_path; DROP SCHEMA r2; DROP ROLE r2_live')
  })

  it('leaves a prepared statement another connection made again under the same name when its first maker closes', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('PREPARE taken_over AS SELECT 1')
    expect((await b.query('DEALLOCATE taken_over')).errors).toEqual([])
    expect((await b.query('PREPARE taken_over AS SELECT 2')).errors).toEqual([])
    await closed(a)
    expect((await b.query('EXECUTE taken_over')).rows).toEqual([
      ['2'],
    ])
    await b.query('DEALLOCATE taken_over')
  })

  it('removes prepared statements with doubled quotes or long names when their connection closes', async () => {
    const a = await connect()
    const long = 'p'.repeat(70)
    expect((await a.query(`PREPARE "q""1" AS SELECT 1; PREPARE ${long} AS SELECT 2`)).errors).toEqual([])
    await closed(a)
    const b = await connect()
    expect((await b.query(`SELECT count(*) FROM pg_prepared_statements WHERE name IN ('q"1', '${'p'.repeat(63)}')`)).rows).toEqual([
      ['0'],
    ])
  })

  it('refuses DEALLOCATE ALL in an aborted transaction with 25P02 and keeps the statements', async () => {
    const a = await connect()
    await a.query('PREPARE kept_plan AS SELECT 7')
    await a.query('BEGIN')
    await a.query('SELECT 1 / 0')
    await a.query('DEALLOCATE ALL')
    expect(a.errorCodes).toEqual(['22012', '25P02'])
    await a.query('ROLLBACK')
    expect((await a.query('EXECUTE kept_plan')).rows).toEqual([
      ['7'],
    ])
    await closed(a)
    const b = await connect()
    expect((await b.query(`SELECT count(*) FROM pg_prepared_statements WHERE name = 'kept_plan'`)).rows).toEqual([
      ['0'],
    ])
  })

  it('lets SET TRANSACTION start a transaction in a message that also creates a temp table', async () => {
    const a = await connect()
    await a.query('BEGIN')
    expect((await a.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE; CREATE TEMP TABLE iso_temp (id int)')).errors).toEqual([])
    await a.query('COMMIT')
  })

  it('deallocate all removes only the SQL prepared statements of the client that sends it', async () => {
    const a = await connect()
    const b = await connect()
    await a.query('PREPARE mine AS SELECT 1')
    await b.query('PREPARE theirs AS SELECT 2')
    expect((await a.query('DEALLOCATE ALL')).errors).toEqual([])
    expect((await b.query(`SELECT name FROM pg_prepared_statements WHERE name IN ('mine', 'theirs')`)).rows).toEqual([
      ['theirs'],
    ])
    await b.query('DEALLOCATE theirs')
  })

  it('another connection closing leaves a connection its settings (F34: tables land in its schema)', async () => {
    const a = await connect()
    await a.query('CREATE SCHEMA s2; SET search_path = s2')
    const b = await connect()
    await b.query('SELECT 1')
    await closed(b)
    await a.query('CREATE TABLE t_where (id int)')
    expect((await a.query(`SELECT relnamespace::regnamespace::text FROM pg_class WHERE relname = 't_where'`)).rows).toEqual([
      ['s2'],
    ])
    await a.query('DROP SCHEMA s2 CASCADE')
  })

  it('an export runs with a fresh session while a connection has set a weak role (F42)', async () => {
    const a = await connect()
    await a.query('CREATE ROLE weak; SET ROLE weak')
    const dir = await mkdtemp(join(tmpdir(), 'sidegres-f42-'))
    try {
      await expect(server().transfer.export({
        file: join(dir, 'out.sql'),
      })).resolves.toMatchObject({ format: 'sql' })
      expect((await a.query('SELECT current_user::text')).rows).toEqual([
        ['weak'],
      ])
    }
    finally {
      await rm(dir, { recursive: true, force: true })
      await a.query('RESET ROLE; DROP ROLE weak')
    }
  })
})
