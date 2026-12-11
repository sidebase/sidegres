import { describe, expect, it } from 'vitest'
import { useTestServer } from './context.ts'

// Each of these ended the PGlite engine with the default max_stack_depth (2MB): V8's stack overflowed first.
describe('server: stack depth', () => {
  const { connect } = useTestServer()

  it.each([
    ['plpgsql recursion', `create function rec(n int) returns int language plpgsql as $$ begin return rec(n + 1); end $$; select rec(0)`],
    ['a recursive CTE calling a function', `create function cte_rec(n int) returns int language plpgsql as $$ begin if n > 0 then return (with recursive r(x) as (select cte_rec(n - 1)) select x from r); end if; return 0; end $$; select cte_rec(10000)`],
    ['2000 nested subqueries', `select ${'(select '.repeat(2000)}1${')'.repeat(2000)}`],
    ['jsonb nested 5000 deep', `select '${'['.repeat(5000)}${']'.repeat(5000)}'::jsonb`],
    // These need the larger V8 stack (`--stack-size`, vitest.config.ts): with Node's default the engine died.
    ['an endlessly recursive SQL function', `create function inf() returns int as 'select inf()' language sql; select inf()`],
    ['SQL recursion 100000 deep', `create function sdeep(n int) returns int language sql as $$ select case when n = 0 then 0 else sdeep(n - 1) + 1 end $$; select sdeep(100000)`],
    ['plpgsql recursion 1000000 deep', `create function pdeep(n int) returns int language plpgsql as $$ begin if n = 0 then return 0; end if; return pdeep(n - 1) + 1; end $$; select pdeep(1000000)`],
    ['a recursive trigger', `create table inf_t (n int); create function inf_fn() returns trigger language plpgsql as $$ begin insert into inf_t values (new.n + 1); return null; end $$; create trigger inf_tr after insert on inf_t for each row execute function inf_fn(); insert into inf_t values (0)`],
  ])('answers %s with 54001 and keeps serving', { timeout: 30_000 }, async (_name, sql) => {
    const client = await connect()
    const result = await client.query(sql)
    expect(client.errorCodes).toEqual(['54001'])
    expect(result.errors[0]).toContain('stack depth limit exceeded')
    expect((await client.query('select 1')).rows).toEqual([
      ['1'],
    ])
    expect((await (await connect()).query('select 2')).rows).toEqual([
      ['2'],
    ])
  })

  it.each([
    ['jsonb nested 100000 deep', `select (repeat('[', 100000) || repeat(']', 100000))::jsonb is not null`],
    ['json nested 100000 deep', `select (repeat('[', 100000) || repeat(']', 100000))::json is not null`],
    ['an expression nested 10000 deep', `select ${'('.repeat(10_000)}1${')'.repeat(10_000)}`],
    ['an expression nested 100000 deep', `select ${'('.repeat(100_000)}1${')'.repeat(100_000)}`],
  ])('fails %s and keeps serving', { timeout: 30_000 }, async (_name, sql) => {
    const client = await connect()
    const result = await client.query(sql)
    expect(result.errors).toHaveLength(1)
    expect((await client.query('select 1')).rows).toEqual([
      ['1'],
    ])
    expect((await (await connect()).query('select 2')).rows).toEqual([
      ['2'],
    ])
  })

  it('still runs moderately deep recursion', async () => {
    const client = await connect()
    await client.query(`create function depth(n int) returns int language plpgsql as $$ begin if n = 0 then return 0; end if; return 1 + depth(n - 1); end $$`)
    expect((await client.query('select depth(50)')).rows).toEqual([
      ['50'],
    ])
  })

  it('runs the pg_dump 18 header', async () => {
    const client = await connect()
    const result = await client.query(`SET statement_timeout = 0; SET lock_timeout = 0; SET idle_in_transaction_session_timeout = 0; SET transaction_timeout = 0; SET client_encoding = 'UTF8'; SET standard_conforming_strings = on; SELECT pg_catalog.set_config('search_path', '', false); SET check_function_bodies = false; SET xmloption = content; SET client_min_messages = warning; SET row_security = off; RESET search_path`)
    expect(result.errors).toEqual([])
    expect((await client.query('select 1')).rows).toEqual([
      ['1'],
    ])
  })

  it('keeps max_stack_depth fixed', async () => {
    const client = await connect()
    expect((await client.query('show max_stack_depth')).rows).toEqual([
      ['200kB'],
    ])
    const result = await client.query(`set max_stack_depth = '2MB'`)
    expect(result.errors[0]).toMatch(/^max_stack_depth cannot be changed/)
    expect(client.errorCodes).toEqual(['0A000'])
    expect((await client.query(`select set_config('max_stack_depth', '2MB', false)`)).errors).toHaveLength(1)
    expect((await client.query('show max_stack_depth')).rows).toEqual([
      ['200kB'],
    ])
  })

  it('keeps temp_file_limit fixed', async () => {
    const client = await connect()
    expect((await client.query('show temp_file_limit')).rows).toEqual([
      ['1GB'],
    ])
    expect((await client.query('set temp_file_limit = -1')).errors[0]).toMatch(/^temp_file_limit cannot be changed/)
    expect(client.errorCodes).toEqual(['0A000'])
  })

  // Each wedged the engine: PGlite runs the timer while idle, and its handler never returns.
  it('refuses to set transaction_timeout', async () => {
    const client = await connect()
    expect((await client.query(`set transaction_timeout = '200ms'`)).errors[0]).toBe('transaction_timeout cannot be changed: its timer wedges the PGlite engine')
    expect(client.errorCodes).toEqual(['0A000'])
  })

  // A lone SET is timed by the server (idleTimeout.test.ts); any other form would reach PGlite.
  it.each(['idle_in_transaction_session_timeout', 'idle_session_timeout'])('refuses to set %s other than in a statement of its own', async (setting) => {
    const client = await connect()
    const expected = `${setting} cannot be changed: set it in a statement of its own (SET ${setting} = …): PGlite's own timer wedges the engine`
    expect((await client.query(`set ${setting} = '200ms'; select 1`)).errors[0]).toBe(expected)
    expect((await client.query(`set local ${setting} = '200ms'`)).errors[0]).toBe(expected)
    expect((await client.query(`select set_config('${setting}', '200ms', false)`)).errors[0]).toBe(expected)
    expect(client.errorCodes).toEqual(['0A000', '0A000', '0A000'])
  })
})
