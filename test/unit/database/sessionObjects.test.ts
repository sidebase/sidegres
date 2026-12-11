import { describe, expect, it } from 'vitest'
import { cleanupSql, objectEffects } from '../../../src/database/sessionObjects.ts'

describe('objectEffects', () => {
  it('names prepared statements, WITH HOLD cursors and their removal; notes possible temporary relations', () => {
    expect(objectEffects(`PREPARE getColumnACLs(oid) AS SELECT 1; PREPARE "Mixed" AS SELECT 2; DEALLOCATE PREPARE old; DEALLOCATE other`)).toEqual({
      prepare: ['getcolumnacls', 'Mixed'],
      deallocate: ['old', 'other'],
      holdCursors: [],
      close: [],
      temp: false,
    })
    expect(objectEffects('DECLARE c1 CURSOR WITH HOLD FOR SELECT 1; DECLARE c2 CURSOR FOR SELECT 1; CLOSE c0; CLOSE ALL')).toMatchObject({
      holdCursors: ['c1'],
      close: ['c0'],
    })
    expect(objectEffects('CREATE TEMP TABLE t (id int)')?.temp).toBe(true)
    expect(objectEffects('SELECT temperature FROM readings')?.temp).toBe(false)
    expect(objectEffects('PREPARE TRANSACTION \'x\'')?.prepare).toEqual([])
    expect(objectEffects('DEALLOCATE ALL')?.deallocate).toEqual([])
    // Must stay first in its transaction: no catalog read before it.
    expect(objectEffects('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE; CREATE TEMP TABLE t (id int)')).toBeNull()
  })

  it('reads names as Postgres stores them: doubled quotes as one, cut to 63 bytes', () => {
    expect(objectEffects(`PREPARE "a""b" AS SELECT 1; DEALLOCATE "x""y"`)).toMatchObject({
      prepare: ['a"b'],
      deallocate: ['x"y'],
    })
    expect(objectEffects(`DECLARE ${'c'.repeat(70)} CURSOR WITH HOLD FOR SELECT 1`)?.holdCursors).toEqual([
      'c'.repeat(63),
    ])
  })

  it('takes quoted words as names, never as keywords or statement ends', () => {
    expect(objectEffects(`PREPARE "transaction" AS SELECT 1; DEALLOCATE "all"; CLOSE "all"`)).toMatchObject({
      prepare: ['transaction'],
      deallocate: ['all'],
      close: ['all'],
    })
    expect(objectEffects(`PREPARE p AS SELECT 1 AS ";"; PREPARE q AS SELECT 2`)?.prepare).toEqual(['p', 'q'])
    expect(objectEffects(`DECLARE c CURSOR "with" hold FOR SELECT 1`)?.holdCursors).toEqual([])
  })
})

describe('cleanupSql', () => {
  it('quotes names and drops only temporary relations by oid', () => {
    const statements = cleanupSql({
      prepared: ['getcolumnacls', 'we"ird'],
      cursors: ['c1'],
      tempOids: ['16384', 'x; DROP'],
    })
    expect(statements.slice(0, 3)).toEqual(['DEALLOCATE "getcolumnacls"', 'DEALLOCATE "we""ird"', 'CLOSE "c1"'])
    expect(statements[3]).toContain(`'{16384}'::oid[]`)
    expect(statements[3]).toContain('pg_my_temp_schema()')
    expect(cleanupSql({ prepared: [], cursors: [], tempOids: [] })).toEqual([])
  })
})
