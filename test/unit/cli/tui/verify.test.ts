import { describe, expect, it } from 'vitest'
import { isVerifySchemaError } from '../../../../src/cli/tui/actions/verify.ts'
import { SidegresError } from '../../../../src/errors.ts'

function verifyError(cause: unknown) {
  return new SidegresError('SEED_FAILED', 'Seed verify failed', {
    details: { phase: 'verify' },
    cause,
  })
}

describe('isVerifySchemaError', () => {
  it('finds a class 42 SQLSTATE down the cause chain', () => {
    const sql = Object.assign(new Error('column "value" does not exist'), { code: '42703' })
    expect(isVerifySchemaError(verifyError(new Error('wrapped', { cause: sql })))).toBe(true)
    expect(isVerifySchemaError(verifyError(Object.assign(new Error('x'), { code: '22007' })))).toBe(false)
    // A syntax error is the check's own fault: seeding again does not fix it.
    expect(isVerifySchemaError(verifyError(Object.assign(new Error('syntax error'), { code: '42601' })))).toBe(false)
    expect(isVerifySchemaError(verifyError(Object.assign(new Error('no schema'), { code: '3F000' })))).toBe(true)
  })

  it('finds it inside an AggregateError', () => {
    const sql = Object.assign(new Error('relation "demo.meta" does not exist'), { code: '42P01' })
    expect(isVerifySchemaError(verifyError(new AggregateError([
      new Error('other'),
      sql,
    ], 'several')))).toBe(true)
  })

  it('ends on a cyclic cause chain', () => {
    const first = new Error('first')
    const second = new Error('second', { cause: first })
    first.cause = second
    expect(isVerifySchemaError(verifyError(first))).toBe(false)
  })
})
