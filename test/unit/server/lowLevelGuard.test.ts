import { describe, expect, it } from 'vitest'
import { BROKEN_LIBRARY_ERROR, CONVERSION_ERROR, CONVERSION_FUNCTION_ERROR, findLowLevelObject, SETTINGS_FUNCTION_ERROR } from '../../../src/server/lowLevelGuard.ts'

describe('findLowLevelObject', () => {
  it.each([
    `create function myconv(text, name) returns bytea language internal strict as 'pg_convert_to'`,
    `CREATE OR REPLACE FUNCTION f(bytea, name, name) RETURNS bytea AS 'pg_convert' LANGUAGE INTERNAL`,
    `create procedure p() language "internal" as 'pg_convert_from'`,
    `create function f() returns void as 'pg_convert' language U&"\\0069nternal"`,
    `create function f() returns void language internal as E'pg\\x5fconvert'`,
    `create function f() returns void language internal as U&'pg\\005fconvert'`,
    `create function public.pg_convert_to(text, name) returns bytea language internal as ''`,
    `do $$ begin execute 'create function f(text, name) returns bytea language internal as ''pg_convert_to'''; end $$`,
  ])('refuses functions bound to a conversion function: %s', (sql) => {
    expect(findLowLevelObject(sql)).toBe(CONVERSION_FUNCTION_ERROR)
  })

  it.each([
    `create function myset(text, text, bool) returns text language internal as 'set_config_by_name'`,
    `create function public.set_config_by_name(text, text, bool) returns text language internal as ''`,
    `do $$ begin execute 'create function s(text, text, bool) returns text language internal as ''set_config_by_name'''; end $$`,
  ])('refuses functions bound to set_config_by_name: %s', (sql) => {
    expect(findLowLevelObject(sql)).toBe(SETTINGS_FUNCTION_ERROR)
  })

  it.each([
    `create function f() returns void as '$libdir/utf8_and_win', 'utf8_to_win' language c`,
    `create function f() returns void as 'euc_jp_and_sjis' language 'c'`,
    `create function f() returns void language c as '/pglite/lib/postgresql/latin_and_mic.so', 'f'`,
    `create function f() returns void language c as '$libdir/libpqwalreceiver', '_PG_init'`,
  ])('refuses C functions from libraries that break the engine: %s', (sql) => {
    expect(findLowLevelObject(sql)).toBe(BROKEN_LIBRARY_ERROR)
  })

  it.each([
    `create conversion myconv for 'UTF8' to 'LATIN1' from utf8_to_iso8859_1`,
    `create default conversion myconv for 'UTF8' to 'LATIN1' from utf8_to_iso8859_1`,
    `update pg_catalog.pg_conversion set condefault = true`,
    `update "pg_conversion" set condefault = true where conname = 'x'`,
    `do $$ begin update pg_conversion set condefault = true; end $$`,
    `create view v as select * from pg_catalog.pg_conversion`,
    `create rule r as on update to t do instead update pg_conversion set condefault = true`,
    `create function f() returns setof pg_conversion language sql as 'select * from pg_conversion'`,
    `copy pg_conversion from '/tmp/conversions.csv'`,
    `copy pg_catalog.pg_conversion to stdout`,
    `with x as (update pg_conversion set condefault = true returning 1) select * from x`,
    `alter conversion utf8_to_iso_8859_1 rename to other`,
    `alter conversion myconv owner to someone`,
    `select * from pg_conversion; update U&"pg_c\\006Fnversion" set condefault = true`,
  ])('refuses conversion changes: %s', (sql) => {
    expect(findLowLevelObject(sql)).toBe(CONVERSION_ERROR)
  })

  it.each([
    `create function f() returns int language sql as 'select 1'`,
    `create function f() returns int language plpgsql as $$ begin return 1; end $$`,
    `create table t (language text, function text)`,
    `select * from pg_conversion`,
    `SELECT n.nspname, c.conname, pg_catalog.pg_encoding_to_char(c.conforencoding), c.condefault FROM pg_catalog.pg_conversion c JOIN pg_catalog.pg_namespace n ON n.oid = c.connamespace ORDER BY 1, 2`,
    `with c as (select * from pg_conversion where condefault) select count(*) from c`,
    `select 'create function f() language c'`,
    `drop conversion if exists myconv`,
    `create function myin(cstring) returns int4 language internal immutable strict as 'int4in'`,
    `CREATE OR REPLACE FUNCTION f(text) RETURNS int AS 'textlen' LANGUAGE INTERNAL`,
    `create function f(a int default cast(1 as int)) returns int language internal as 'int4abs'`,
    `create function f() returns void as '$libdir/nonexistent', 'f' language c`,
    `create function f() returns void as 'regress' language 'c'`,
    `DO $$ BEGIN RAISE NOTICE '%', format('%I.%I = %L', 'Sch', 'tbl', E'it\\'s'); END $$`,
  ])('allows %s', (sql) => {
    expect(findLowLevelObject(sql)).toBeNull()
  })
})

describe('findLowLevelObject on body literals that are no SQL', () => {
  it('leaves a regex ending in $ alone', () => {
    expect(findLowLevelObject(`DO $x$ BEGIN IF raw !~ '^\\d{4}$' THEN NULL; END IF; END $x$`)).toBeNull()
  })
})
