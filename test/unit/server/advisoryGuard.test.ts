import { describe, expect, it } from 'vitest'
import { callsAdvisoryElsewhere } from '../../../src/server/advisoryGuard.ts'

describe('callsAdvisoryElsewhere', () => {
  it('finds advisory calls in any statement, quoted or schema-qualified', () => {
    expect(callsAdvisoryElsewhere('begin; select pg_advisory_xact_lock(31);')).toBe(true)
    expect(callsAdvisoryElsewhere('select id from jobs where pg_try_advisory_lock(id) limit 1')).toBe(true)
    expect(callsAdvisoryElsewhere('select pg_catalog."pg_advisory_lock" /* c */ (1)')).toBe(true)
    expect(callsAdvisoryElsewhere('create view v as select pg_advisory_unlock_all()')).toBe(true)
    expect(callsAdvisoryElsewhere('create table rule as select pg_advisory_lock(31)')).toBe(true)
  })

  it('finds any mention in a DO body', () => {
    expect(callsAdvisoryElsewhere('do $$ begin perform pg_advisory_lock(1); end $$')).toBe(true)
    expect(callsAdvisoryElsewhere(`DO LANGUAGE plpgsql 'begin execute ''select pg_try_advisory_lock(2)''; end'`)).toBe(true)
  })

  it('counts SQL it cannot read that mentions one', () => {
    expect(callsAdvisoryElsewhere(`select 'it\\'s'; select pg_advisory_lock(1)`)).toBe(true)
  })

  it('leaves data, names without a call and later bodies alone', () => {
    expect(callsAdvisoryElsewhere(`select proname from pg_proc where proname like 'pg_advisory%'`)).toBe(false)
    expect(callsAdvisoryElsewhere(`insert into notes values ('call pg_advisory_lock(1) first')`)).toBe(false)
    expect(callsAdvisoryElsewhere('select pg_advisory_lock from t')).toBe(false)
    expect(callsAdvisoryElsewhere('create or replace function f() returns void language sql as $$ select pg_advisory_lock(1) $$')).toBe(false)
    expect(callsAdvisoryElsewhere('create function f() returns void language sql begin atomic select pg_advisory_lock(1); end')).toBe(false)
    expect(callsAdvisoryElsewhere('select 1')).toBe(false)
  })
})
