import { describe, expect, it } from 'vitest'
import { findUnsupportedCopy } from '../../../src/server/copyGuard.ts'
import { findRefusedSetting, isSupportedClientEncoding } from '../../../src/server/settingsGuard.ts'

const PG_SETTINGS_ERROR = 'pg_settings cannot be updated: it holds settings that keep the PGlite engine alive'

function encodingError(encoding: string) {
  return `client_encoding "${encoding}" is not supported: the server only speaks UTF8 (and SQL_ASCII)`
}

describe('findRefusedSetting: client encoding', () => {
  it('finds every way to set another client encoding', () => {
    expect(findRefusedSetting(`set client_encoding to 'LATIN1'; select 'ä' as x`)).toBe(encodingError('LATIN1'))
    expect(findRefusedSetting('SET client_encoding = latin1')).toBe(encodingError('latin1'))
    expect(findRefusedSetting('set session client_encoding to "SJIS"')).toBe(encodingError('SJIS'))
    expect(findRefusedSetting(`SET LOCAL client_encoding TO 'win1252'`)).toBe(encodingError('win1252'))
    expect(findRefusedSetting(`SET NAMES 'LATIN1'`)).toBe(encodingError('LATIN1'))
    expect(findRefusedSetting('set /* x */ names sjis')).toBe(encodingError('sjis'))
    expect(findRefusedSetting(`select set_config('client_encoding', 'LATIN1', false)`)).toBe(encodingError('LATIN1'))
    expect(findRefusedSetting(`select 1; select set_config( 'client_encoding' , $$EUC_JP$$ , true)`)).toBe(encodingError('EUC_JP'))
    expect(findRefusedSetting(`alter database postgres set client_encoding = 'LATIN1'`)).toBe(encodingError('LATIN1'))
    expect(findRefusedSetting(`update pg_settings set setting = 'LATIN1' where name = 'client_encoding'`)).toBe(PG_SETTINGS_ERROR)
  })

  it('fails closed on values and names it cannot see', () => {
    expect(findRefusedSetting(`select set_config('client_encoding', $1, false)`)).toBe(encodingError('$1'))
    expect(findRefusedSetting(`select set_config('client_encoding', lower('LATIN1'), false)`)).toBe(encodingError('lower'))
    expect(findRefusedSetting(`select set_config($1, $2, false)`)).toMatch(/^set_config with a setting name that is not a literal/)
    expect(findRefusedSetting(`set client_encoding to 'a\\'; latin1; --'`)).toContain('cannot read it for sure')
  })

  it('allows UTF8, SQL_ASCII, DEFAULT and RESET', () => {
    for (const sql of [
      `set client_encoding to 'UTF8'`,
      `set client_encoding = 'utf-8'`,
      'SET client_encoding TO unicode',
      `SET NAMES 'SQL_ASCII'`,
      'set client_encoding to default',
      'reset client_encoding',
      'RESET ALL',
      `select set_config('client_encoding', 'UTF8', false)`,
      `select set_config('app.user_id', $1, true)`,
    ])
      expect(findRefusedSetting(sql), sql).toBeNull()
  })
})

describe('findRefusedSetting: locked settings', () => {
  it('refuses any change of a locked setting', () => {
    for (const sql of [
      `set max_stack_depth = '2MB'`,
      'SET max_stack_depth TO 7000',
      `select set_config('max_stack_depth', '2MB', false)`,
      `alter system set max_stack_depth = '2MB'`,
      `ALTER DATABASE postgres SET max_stack_depth TO '2MB'`,
      `alter role postgres set "max_stack_depth" = '2MB'`,
      `alter user postgres in database postgres set max_stack_depth = '2MB'`,
    ])
      expect(findRefusedSetting(sql), sql).toMatch(/^max_stack_depth cannot be changed/)
    expect(findRefusedSetting('set temp_file_limit = -1')).toMatch(/^temp_file_limit cannot be changed/)
    expect(findRefusedSetting(`alter system set temp_file_limit to '100GB'`)).toMatch(/^temp_file_limit cannot be changed/)
    expect(findRefusedSetting('set log_min_error_statement = error')).toMatch(/^log_min_error_statement cannot be changed/)
    expect(findRefusedSetting(`SET log_min_error_statement TO 'PANIC'`)).toBeNull()
    for (const sql of [
      `set log_statement = 'all'`,
      'set log_min_duration_statement = 0',
      'SET debug_print_plan = on',
      `alter role postgres set log_statement = 'all'`,
      'set log_transaction_sample_rate = 1',
    ])
      expect(findRefusedSetting(sql), sql).toMatch(/cannot be changed: PGlite copies statements/)
    for (const sql of [
      `set log_statement = none`,
      'set log_min_duration_statement = -1',
      'SET debug_print_plan = off',
      'set log_transaction_sample_rate = 0',
    ])
      expect(findRefusedSetting(sql), sql).toBeNull()
    expect(findRefusedSetting(`UPDATE pg_settings SET setting = '2MB' WHERE name = 'max_stack_depth'`)).toBe(PG_SETTINGS_ERROR)
  })

  it('refuses SET of a guarded setting in function and procedure definitions', () => {
    expect(findRefusedSetting(`CREATE FUNCTION f() RETURNS int LANGUAGE sql SET max_stack_depth = '2MB' AS 'select 1'`)).toMatch(/^max_stack_depth cannot be changed/)
    expect(findRefusedSetting('ALTER FUNCTION f() SET temp_file_limit = -1')).toMatch(/^temp_file_limit cannot be changed/)
    expect(findRefusedSetting(`CREATE PROCEDURE p() LANGUAGE sql SET idle_session_timeout = '1s' AS 'select 1'`)).toMatch(/^idle_session_timeout cannot be changed/)
    expect(findRefusedSetting('ALTER TABLE t ALTER COLUMN c SET DEFAULT 1')).toBeNull()
  })

  it('refuses any UPDATE of pg_settings and a quoted set_config', () => {
    expect(findRefusedSetting(`UPDATE "pg_settings" SET setting = '2MB' WHERE name = 'max_stack_depth'`)).toBe(PG_SETTINGS_ERROR)
    expect(findRefusedSetting(`UPDATE pg_settings SET setting = '2MB' WHERE name LIKE 'max_stack%'`)).toBe(PG_SETTINGS_ERROR)
    expect(findRefusedSetting(`WITH u AS (UPDATE pg_settings SET setting = '2MB' WHERE name = 'max_stack_depth' RETURNING 1) SELECT * FROM u`)).toBe(PG_SETTINGS_ERROR)
    expect(findRefusedSetting(`SELECT "set_config"('max_stack_depth', '2MB', false)`)).toMatch(/^max_stack_depth cannot be changed/)
    for (const sql of [
      `UPDATE ONLY pg_settings SET setting = '2MB'`,
      `update pg_catalog.pg_settings set setting = '2MB'`,
      `UPDATE "pg_catalog" . "pg_settings" AS s SET setting = '2MB'`,
      `update pg_settings* set setting = '2MB'`,
      `select 1; update pg_settings`,
      // Unreadable SQL fails closed.
      `update pg_settings set setting = 'x' where name = 'open`,
    ])
      expect(findRefusedSetting(sql), sql).toBe(PG_SETTINGS_ERROR)
  })

  it('allows the set_config query of pg_dump 18, and only that shape', () => {
    const pgDump = `SELECT set_config(name, 'view, foreign-table', false) FROM pg_settings WHERE name = 'restrict_nonsystem_relation_kind'`
    for (const sql of [
      pgDump,
      `${pgDump};`,
      `select set_config(name, 'x', true) from pg_catalog.pg_settings where name in ('restrict_nonsystem_relation_kind', 'work_mem')`,
    ])
      expect(findRefusedSetting(sql), sql).toBeNull()
    for (const sql of [
      `SELECT set_config(name, '2MB', false) FROM pg_settings WHERE name = 'max_stack_depth'`,
      `SELECT set_config(name, '5s', false) FROM pg_settings WHERE name IN ('work_mem', 'idle_session_timeout')`,
      `SELECT set_config(name, '2MB', false) FROM pg_settings WHERE name LIKE 'max_stack%'`,
      `SELECT set_config(name, '2MB', false) FROM pg_settings`,
      `SELECT set_config(name, '2MB', false) FROM pg_settings WHERE name = 'work_mem' OR true`,
      `SELECT set_config(name, setting, false) FROM pg_settings WHERE name = 'work_mem'`,
      `SELECT set_config(name, 'x', false) FROM other WHERE name = 'work_mem'`,
      `SELECT 1, set_config(name, 'x', false) FROM pg_settings WHERE name = 'work_mem'`,
      `SELECT set_config(name, 'x', false) FROM pg_settings WHERE name = $1`,
      `SELECT set_config(name, '1s', false) FROM pg_settings WHERE name = E'idle\\x5fsession_timeout'`,
      `SELECT set_config(name, '1s', false) FROM pg_settings WHERE name IN ('work_mem', E'transaction\\x5ftimeout')`,
      // A quoted identifier is the column, not the bare word pg_dump sends.
      `SELECT set_config("name", '1000', false) FROM pg_settings WHERE name = 'idle_session_timeout'`,
      `SELECT set_config("name", '1000', false) FROM pg_settings WHERE name = 'work_mem'`,
      `SELECT set_config(E'idle\\x5fsession_timeout', '1s', false)`,
      `SELECT set_config(E'work\\x5fmem', '1MB', false)`,
    ])
      expect(findRefusedSetting(sql), sql).toMatch(/^set_config with a setting name that is not a literal/)
  })

  it('refuses a view over pg_settings, which updates like pg_settings', () => {
    const VIEW_ERROR = 'a view over pg_settings is not supported: updating it would change settings that keep the PGlite engine alive'
    for (const sql of [
      'CREATE VIEW v AS SELECT name, setting FROM pg_settings',
      'create or replace temp view v as select * from pg_catalog.pg_settings where name = \'work_mem\'',
      'CREATE TEMPORARY RECURSIVE VIEW v (n) AS SELECT 1 FROM "pg_settings"',
      'create view v as select * from pg_settings where name = \'open',
    ])
      expect(findRefusedSetting(sql), sql).toBe(VIEW_ERROR)
    for (const sql of [
      'CREATE VIEW v AS SELECT name FROM app_settings WHERE name = \'pg_settings\'',
      'CREATE TABLE view_log (pg_settings text)',
      'SELECT name, setting FROM pg_settings',
      'CREATE MATERIALIZED VIEW m AS SELECT * FROM pg_settings',
    ])
      expect(findRefusedSetting(sql), sql).toBeNull()
  })

  it('allows reading pg_settings inside an UPDATE of another table', () => {
    for (const sql of [
      `UPDATE t SET x = (SELECT setting FROM pg_settings WHERE name = 'work_mem')`,
      `update t set x = s.setting from pg_settings s where s.name = t.name`,
      `update app.pg_settings_copy set x = 1`,
      `select * from pg_settings for update of pg_settings`,
      `insert into t values (1) on conflict (id) do update set x = (select count(*) from pg_settings)`,
    ])
      expect(findRefusedSetting(sql), sql).toBeNull()
  })

  it('refuses the timeouts that fire while idle', () => {
    expect(findRefusedSetting(`set transaction_timeout = '200ms'`)).toBe('transaction_timeout cannot be changed: its timer wedges the PGlite engine')
    for (const setting of ['idle_in_transaction_session_timeout', 'idle_session_timeout'])
      expect(findRefusedSetting(`set ${setting} = '200ms'`)).toBe(`${setting} cannot be changed: set it in a statement of its own (SET ${setting} = …): PGlite's own timer wedges the engine`)
    expect(findRefusedSetting(`set statement_timeout = '1s'`)).toBeNull()
  })
})

describe('findRefusedSetting: mentions are not changes', () => {
  it('allows reading settings and naming them in ordinary SQL', () => {
    for (const sql of [
      `SELECT name, setting FROM pg_settings WHERE name = 'max_stack_depth' ORDER BY name`,
      `SELECT name FROM pg_settings WHERE name IN ('temp_file_limit', 'work_mem')`,
      `SELECT name, setting FROM pg_settings WHERE name IN ('client_encoding','server_encoding')`,
      `select * from pg_settings where name = 'client_encoding' and setting = 'UTF8' or name = 'max_stack_depth' limit 5`,
      'SELECT transaction_timeout FROM app_config',
      `INSERT INTO app_config (transaction_timeout, name) VALUES (30, 'x')`,
      'SELECT client_encoding FROM t',
      `select 'LATIN1' as client_encoding`,
      `update app_config set transaction_timeout = 30 where client_encoding = 'LATIN1'`,
      `select current_setting('temp_file_limit'), current_setting('client_encoding'), 'LATIN1'`,
      'show max_stack_depth',
      'show client_encoding',
      'reset max_stack_depth',
      'set max_stack_depth to default',
      `select 'set client_encoding to latin1'`,
      'select names from people',
      `update people set names = 'LATIN1'`,
    ])
      expect(findRefusedSetting(sql), sql).toBeNull()
  })
})

describe('isSupportedClientEncoding', () => {
  it('ignores case and punctuation like Postgres', () => {
    expect(isSupportedClientEncoding('Utf_8')).toBe(true)
    expect(isSupportedClientEncoding('sql-ascii')).toBe(true)
    expect(isSupportedClientEncoding('LATIN1')).toBe(false)
  })
})

describe('pg_dump output', () => {
  it('allows every line of the pg_dump 18 header', () => {
    for (const line of [
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'SET idle_in_transaction_session_timeout = 0;',
      'SET transaction_timeout = 0;',
      `SET client_encoding = 'UTF8';`,
      'SET standard_conforming_strings = on;',
      `SELECT pg_catalog.set_config('search_path', '', false);`,
      'SET check_function_bodies = false;',
      'SET xmloption = content;',
      'SET client_min_messages = warning;',
      'SET row_security = off;',
    ])
      expect(findRefusedSetting(line), line).toBeNull()
  })

  it('allows turning a timeout off, but not on, and the locked stack depth itself', () => {
    expect(findRefusedSetting(`set idle_session_timeout = '0s'`)).toBeNull()
    expect(findRefusedSetting(`select set_config('transaction_timeout', '0', false)`)).toBeNull()
    expect(findRefusedSetting('set transaction_timeout to default')).toBeNull()
    expect(findRefusedSetting('reset idle_session_timeout')).toBeNull()
    expect(findRefusedSetting(`SET idle_session_timeout = '5s'`)).toMatch(/^idle_session_timeout cannot be changed/)
    expect(findRefusedSetting('set transaction_timeout = 10')).toMatch(/^transaction_timeout cannot be changed/)
    expect(findRefusedSetting(`set max_stack_depth = '200kB'`)).toBeNull()
    expect(findRefusedSetting(`set max_stack_depth = '2MB'`)).toMatch(/^max_stack_depth cannot be changed/)
    // Only as the whole value.
    expect(findRefusedSetting(`select set_config('idle_session_timeout', '0' || '5000', false)`)).toMatch(/^idle_session_timeout cannot be changed/)
    expect(findRefusedSetting(`select set_config('transaction_timeout', '0'::text || '1s', false)`)).toMatch(/^transaction_timeout cannot be changed/)
    expect(findRefusedSetting(`set transaction_timeout = 0 || 5`)).toMatch(/^transaction_timeout cannot be changed/)
    expect(findRefusedSetting(`select set_config('transaction_timeout', '0', false), 1`)).toBeNull()
    expect(findRefusedSetting(`alter role app set idle_session_timeout = 0`)).toBeNull()
  })
})

describe('guards on large SQL', () => {
  it('streams over large SQL', () => {
    const values = Array.from({ length: 200_000 }, (_, index) => `(${index}, 'v${index}')`).join(', ')
    const sql = `insert into t values ${values}; select a${'b'.repeat(5 * 1024 * 1024)}; set max_stack_depth = '2MB'`
    const started = performance.now()
    expect(findRefusedSetting(sql)).toMatch(/^max_stack_depth cannot be changed/)
    expect(findUnsupportedCopy(`${sql}; copy t from stdin`)).toBe('stdin')
    expect(performance.now() - started).toBeLessThan(10_000)
  })
})
