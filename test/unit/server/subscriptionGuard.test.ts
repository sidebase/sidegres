import { describe, expect, it } from 'vitest'
import { changesSubscription } from '../../../src/server/subscriptionGuard.ts'

describe('changesSubscription', () => {
  it('finds CREATE and ALTER SUBSCRIPTION in any statement', () => {
    expect(changesSubscription(`CREATE SUBSCRIPTION s CONNECTION 'host=x' PUBLICATION p`)).toBe(true)
    expect(changesSubscription('alter subscription s disable')).toBe(true)
    expect(changesSubscription('select 1; /* x */ create\nsubscription "s" connection \'\' publication p')).toBe(true)
  })

  it('finds them in code bodies, also built for EXECUTE', () => {
    expect(changesSubscription(`do $$ begin execute 'create subscription s connection ''host=x'' publication p with (connect=false)'; end $$`)).toBe(true)
    expect(changesSubscription(`do $$ begin create subscription s connection 'host=x' publication p with (connect = false); end $$`)).toBe(true)
    expect(changesSubscription(`create or replace function f() returns void language plpgsql as $f$ begin if true then alter subscription s enable; end if; end $f$`)).toBe(true)
    expect(changesSubscription(`create procedure p() language sql as 'create subscription s connection '''' publication p'`)).toBe(true)
    expect(changesSubscription(`do $$ begin execute format('create %s s connection ''x'' publication p', 'subscription'); end $$`)).toBe(true)
  })

  it('sees through comments and escapes', () => {
    expect(changesSubscription(`create/**/subscription s connection 'x' publication p`)).toBe(true)
    expect(changesSubscription(`alter -- x\nsubscription s disable`)).toBe(true)
    expect(changesSubscription(`do E'begin create sub\\x73cription s connection ''x'' publication p; end'`)).toBe(true)
    expect(changesSubscription(`do U&'begin create sub\\0073cription s connection ''x'' publication p; end'`)).toBe(true)
    expect(changesSubscription(`do U&'begin create sub!0073cription s; end' UESCAPE '!'`)).toBe(true)
  })

  it('fails closed on unreadable SQL shaped like one', () => {
    expect(changesSubscription(`create subscription s connection 'host=x`)).toBe(true)
    expect(changesSubscription(`select 'open`)).toBe(false)
    expect(changesSubscription(`do $$ begin execute 'create subscription s connection ''x'; end $$`)).toBe(true)
  })

  it('leaves other statements alone', () => {
    expect(changesSubscription('create table subscription (id int)')).toBe(false)
    expect(changesSubscription(`select 'create subscription s'`)).toBe(false)
    expect(changesSubscription('create publication p for all tables')).toBe(false)
    expect(changesSubscription('drop subscription if exists s')).toBe(false)
    expect(changesSubscription('alter table subscription add column x int')).toBe(false)
    expect(changesSubscription(`insert into notes values ('create subscription s')`)).toBe(false)
    expect(changesSubscription(`do $$ begin raise notice 'no subscriptions here'; end $$`)).toBe(false)
    expect(changesSubscription(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'subscription' AND column_name = 'plan') THEN ALTER TABLE subscription ADD COLUMN plan text; END IF; END $$`)).toBe(false)
    expect(changesSubscription(`CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN CREATE TEMP TABLE t AS SELECT * FROM subscription; END $$`)).toBe(false)
    // `E'…'` in a body: only its decoded reading counts, not the raw one with an open quote.
    expect(changesSubscription(`DO $$ BEGIN RAISE NOTICE '%', format('%I.%I = %L', 'Sch', 'tbl', E'it\\'s'); END $$`)).toBe(false)
    // A literal that is no SQL (a regex ending in `$`) is unreadable as SQL, but cannot hide a subscription.
    expect(changesSubscription(`DO $x$ BEGIN IF raw !~ '^\\d{4}$' THEN NULL; END IF; END $x$`)).toBe(false)
    expect(changesSubscription(`DO $x$ BEGIN EXECUTE E'\\x63reate subscription s connection ''x'' publication p $'; END $x$`)).toBe(true)
  })
})
