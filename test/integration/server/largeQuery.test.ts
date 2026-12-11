import { describe, expect, it } from 'vitest'
import { useTestServer } from './context.ts'

describe('server: a large query', () => {
  const { connect } = useTestServer()

  // The SQL scanners stream or cap their input; per-scanner limits are unit-tested.
  it('answers a 2 MB query of many tokens and keeps the connection', { timeout: 60_000 }, async () => {
    const a = await connect()
    const result = await a.query(`SELECT SELECT ${'a,'.repeat(1024 * 1024)}`)
    expect(result.errors).toEqual(['syntax error at or near "SELECT"'])
    expect((await a.query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
  })
})
