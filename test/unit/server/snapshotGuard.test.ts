import { describe, expect, it } from 'vitest'
import { usesSynchronizedSnapshot } from '../../../src/server/snapshotGuard.ts'

describe('usesSynchronizedSnapshot', () => {
  it('finds what parallel pg_dump sends, behind comments and in any statement', () => {
    expect(usesSynchronizedSnapshot('SELECT pg_catalog.pg_export_snapshot()')).toBe(true)
    expect(usesSynchronizedSnapshot('select PG_EXPORT_SNAPSHOT ( )')).toBe(true)
    expect(usesSynchronizedSnapshot('select "pg_export_snapshot"()')).toBe(true)
    expect(usesSynchronizedSnapshot(`SET TRANSACTION SNAPSHOT '00000003-0000001B-1'`)).toBe(true)
    expect(usesSynchronizedSnapshot(`begin; /* x */ set\n transaction snapshot '1'`)).toBe(true)
  })

  it('leaves literals, comments, other names and other SET TRANSACTION alone', () => {
    expect(usesSynchronizedSnapshot(`select 'pg_export_snapshot()'`)).toBe(false)
    expect(usesSynchronizedSnapshot('select 1 -- pg_export_snapshot()')).toBe(false)
    expect(usesSynchronizedSnapshot('select "PG_EXPORT_SNAPSHOT"()')).toBe(false)
    expect(usesSynchronizedSnapshot('select my_pg_export_snapshot()')).toBe(false)
    expect(usesSynchronizedSnapshot('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')).toBe(false)
    expect(usesSynchronizedSnapshot(`select 'set transaction snapshot'`)).toBe(false)
  })

  it('fails closed on SQL it cannot read for sure', () => {
    expect(usesSynchronizedSnapshot(`select pg_export_snapshot(), 'unterminated`)).toBe(true)
    expect(usesSynchronizedSnapshot(`select 'unterminated`)).toBe(false)
  })
})
