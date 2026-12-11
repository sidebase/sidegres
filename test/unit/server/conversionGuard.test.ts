import { describe, expect, it } from 'vitest'
import { findUnsupportedConversion } from '../../../src/server/conversionGuard.ts'
import { findUnsupportedCopyEncoding } from '../../../src/server/copyGuard.ts'

describe('findUnsupportedConversion', () => {
  it.each([
    `select convert_to('é', 'LATIN1')`,
    `select convert('é'::bytea, 'UTF8', 'WIN1252')`,
    `select convert_from('\\x82a0'::bytea, 'SJIS')`,
    `select pg_catalog.convert_to('é', 'LATIN2')`,
    `select "pg_catalog"."convert_to"('é', 'EUC_KR')`,
    `SELECT CONVERT_TO('x', 'latin9')`,
    `select 1; select convert_to('x', 'LATIN1')`,
    `select convert_to('x', 'LATIN1'::name)`,
    `select length(convert_from(convert_to('x', 'UTF8'), 'EUC_JP'))`,
    `select convert('x', 'LATIN1', 'LATIN2')`,
    `select convert_to/**/('é','LATIN1')`,
    `select convert_to --x\n('é','LATIN1')`,
    `select pg_catalog/**/./**/convert_to ('é','LATIN1')`,
    `select U&"\\0063onvert_to"('é', 'LATIN1')`,
    `select U&"pg_c\\0061talog".convert_to('é', 'LATIN1')`,
    `do E'begin perform convert\\x5fto(''x'', ''LATIN1''); end'`,
  ])('refuses %s', (sql) => {
    expect(findUnsupportedConversion(sql)).toMatch(/is not supported: PGlite cannot run encoding conversions/)
  })

  it.each([
    `select convert_to('abc', 'UTF8')`,
    `select convert_to('abc', 'utf-8')`,
    `select convert_to('abc', 'SQL_ASCII')`,
    `select convert_from('\\xe9'::bytea, 'LATIN1')`,
    `select convert_from('\\xe9'::bytea, 'ISO-8859-1')`,
    `select convert('\\xe9'::bytea, 'LATIN1', 'UTF8')`,
    `select convert_to('x', 'UNICODE'::text)`,
  ])('allows %s', (sql) => {
    expect(findUnsupportedConversion(sql)).toBeNull()
  })

  it.each([
    `select convert_to('x', $1)`,
    `select convert_to('x', enc) from t`,
    `select convert_to('x', 'LAT' || 'IN1')`,
    `select convert_to(string => 'x', dest_encoding => 'UTF8')`,
    `select convert('x', 'UTF8', current_setting('client_encoding'))`,
  ])('refuses a non-literal encoding: %s', (sql) => {
    expect(findUnsupportedConversion(sql)).toMatch(/not a string literal|is not supported/)
  })

  it('refuses a call that does not close and unreadable SQL with a call', () => {
    expect(findUnsupportedConversion(`select convert_to('x', 'LATIN1'`)).not.toBeNull()
    expect(findUnsupportedConversion(`select convert_to('x', 'LATIN1'); select 'open`)).not.toBeNull()
  })

  it('refuses a U& name with UESCAPE it does not decode', () => {
    expect(findUnsupportedConversion(`select U&"!0063onvert_to" UESCAPE '!' ('é', 'LATIN1')`)).toMatch(/cannot read it for sure/)
  })

  it('leaves SQL a body builds at run time to the engine, whose broken conversions are turned off', () => {
    expect(findUnsupportedConversion(`do $$ begin execute format('select %s(%L,%L)','convert_to','é','LATIN1'); end $$`)).toBeNull()
    expect(findUnsupportedConversion(`do $$ begin raise notice 'convert done'; perform convert_to('x', 'UTF8'); end $$`)).toBeNull()
  })

  it('reads code bodies like statements', () => {
    expect(findUnsupportedConversion(`do $$ begin perform convert_to('é', 'LATIN1'); end $$`)).not.toBeNull()
    expect(findUnsupportedConversion(`create or replace function f() returns bytea language sql as 'select convert_to(''x'', ''SJIS'')'`)).not.toBeNull()
    expect(findUnsupportedConversion(`do $$ begin execute 'select convert_to(''x'', ''LATIN1'')'; end $$`)).not.toBeNull()
    expect(findUnsupportedConversion(`do $$ begin perform convert_to('x', 'UTF8'); end $$`)).toBeNull()
    expect(findUnsupportedConversion(`DO $$ BEGIN RAISE NOTICE '%', format('%I.%I = %L', 'Sch', 'tbl', E'it\\'s'); END $$`)).toBeNull()
    expect(findUnsupportedConversion(`do $$ begin execute E'select convert_to(\\'x\\', \\'LATIN1\\')'; end $$`)).not.toBeNull()
  })

  it.each([
    `select 'convert_to(x, ''LATIN1'')'`,
    `select convert, convert_to from conversions`,
    `create table conversions (convert text, convert_from text)`,
    `insert into conversions (convert) values ('LATIN1')`,
    `select "Convert_To"('x', 'LATIN1')`,
    `select app.convert_to('x', 'LATIN1')`,
    `select t.convert from t`,
    `create function convert_to(text, text) returns int language sql as 'select 1'`,
    `drop function app.convert(text)`,
    `-- convert_to('x', 'LATIN1')\nselect 1`,
    `insert into notes values ('select convert_to(''x'', ''LATIN1'')')`,
  ])('leaves identifiers, strings and comments named convert alone: %s', (sql) => {
    expect(findUnsupportedConversion(sql)).toBeNull()
  })
})

describe('findUnsupportedCopyEncoding', () => {
  it.each([
    [`copy t to stdout with (format csv, encoding 'LATIN1')`, 'LATIN1'],
    [`COPY t FROM '/tmp/x' (ENCODING 'WIN1252')`, 'WIN1252'],
    [`copy (select 1) to stdout (encoding latin1)`, 'latin1'],
    [`copy t (a, b) to stdout (encoding 'SJIS', header)`, 'SJIS'],
    [`COPY/**/t/**/TO stdout/**/(ENCODING/**/'LATIN1')`, 'LATIN1'],
    [`copy t to stdout (format csv, "encoding" 'LATIN1')`, 'LATIN1'],
    [`copy t to stdout (U&"\\0065ncoding" 'WIN1252')`, 'WIN1252'],
    [`copy t to stdout (encoding U&'LATIN\\0031')`, 'LATIN1'],
    [`copy t to stdout (U&"!0065ncoding" UESCAPE '!' 'LATIN1')`, ''],
  ])('finds %s', (sql, encoding) => {
    expect(findUnsupportedCopyEncoding(sql)).toBe(encoding)
  })

  it.each([
    `copy t to stdout with (format csv, encoding 'UTF8')`,
    `copy t to stdout (encoding 'sql_ascii')`,
    `copy t (encoding, b) to stdout`,
    `copy (select a, encoding x from t) to stdout`,
    `copy (select encoding from t) to stdout (encoding 'utf-8')`,
    `select 'copy t to stdout (encoding latin1)'`,
    `create table t (encoding text)`,
    `copy t to stdout (encoding U&'UTF8')`,
    `copy t to stdout ("ENCODING" 'LATIN1')`,
  ])('allows %s', (sql) => {
    expect(findUnsupportedCopyEncoding(sql)).toBeNull()
  })

  it('reads COPY in code bodies', () => {
    expect(findUnsupportedCopyEncoding(`do $$ begin execute 'copy e to ''/tmp/x.csv'' (encoding ''latin1'')'; end $$`)).toBe('latin1')
    expect(findUnsupportedCopyEncoding(`create function f() returns void language plpgsql as $$ begin copy t to '/tmp/x' (encoding 'WIN1252'); end $$`)).toBe('WIN1252')
    expect(findUnsupportedCopyEncoding(`do $$ begin copy t to '/tmp/x' (encoding 'utf8'); end $$`)).toBeNull()
    expect(findUnsupportedCopyEncoding(`do $$ begin perform 1; end $$`)).toBeNull()
  })

  it('leaves body literals that are no SQL alone, but not escaped COPY in them', () => {
    const regex = `DO $x$ BEGIN IF raw !~ '^\\d{4}-\\d{2}-\\d{2}$' THEN RAISE EXCEPTION 'not YYYY-MM-DD'; END IF; END $x$`
    expect(findUnsupportedCopyEncoding(regex)).toBeNull()
    expect(findUnsupportedConversion(regex)).toBeNull()
    expect(findUnsupportedCopyEncoding(`DO $x$ BEGIN EXECUTE E'COPY t FROM ''/f'' WITH (ENCODING ''LATIN1'') $'; END $x$`)).toBe('')
  })

  it('fails closed on unreadable SQL', () => {
    expect(findUnsupportedCopyEncoding(`copy t to stdout (encoding 'LATIN1`)).toBe('')
  })
})
