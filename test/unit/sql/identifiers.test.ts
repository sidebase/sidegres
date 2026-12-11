import { describe, expect, it } from 'vitest'
import { cleanupSql } from '../../../src/database/sessionObjects.ts'
import { switchStatements } from '../../../src/database/sessionSettings.ts'
import { quoteIdent, truncateIdentifier } from '../../../src/sql/identifiers.ts'
import { quoteIdent as diffQuoteIdent } from '../../../src/transfer/diff/identifiers.ts'

describe('quoteIdent', () => {
  it('quotes a name and doubles its quotes, for every user', () => {
    expect(quoteIdent('a"b')).toBe('"a""b"')
    expect(diffQuoteIdent).toBe(quoteIdent)
    expect(cleanupSql({
      prepared: ['p"1'],
      cursors: [],
      tempOids: [],
    })).toEqual(['DEALLOCATE "p""1"'])
    expect(switchStatements(new Map([
      ['app."x', '1'],
    ]), null, new Map()).map(statement => statement.sql)).toEqual(['RESET "app"."""x"'])
  })
})

describe('truncateIdentifier', () => {
  it('cuts names to 63 bytes at a character boundary, like Postgres', () => {
    expect(truncateIdentifier('a'.repeat(63))).toBe('a'.repeat(63))
    expect(truncateIdentifier('a'.repeat(70))).toBe('a'.repeat(63))
    expect(truncateIdentifier(`${'a'.repeat(62)}é`)).toBe('a'.repeat(62))
    expect(truncateIdentifier('ü'.repeat(40))).toBe('ü'.repeat(31))
  })
})
