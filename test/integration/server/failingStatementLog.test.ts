import { describe, expect, it } from 'vitest'
import { useTestServer } from './context.ts'

// PGlite copied a failing statement into its log; one of about 100 MB exhausted the server's heap.
describe('server: failing statements are not logged by PGlite', () => {
  const { connect } = useTestServer()

  it('keeps log_min_error_statement at panic, also after RESET ALL', async () => {
    const client = await connect()
    expect((await client.query('SHOW log_min_error_statement')).rows).toEqual([
      ['panic'],
    ])
    await client.query('RESET ALL')
    expect((await client.query('SHOW log_min_error_statement')).rows).toEqual([
      ['panic'],
    ])
  })

  it('refuses to turn on statement logging with 0A000', async () => {
    const client = await connect()
    await client.query(`SET log_statement = 'all'`)
    await client.query('SET log_min_duration_statement = 0')
    expect(client.errorCodes).toEqual(['0A000', '0A000'])
    expect((await client.query('SHOW log_statement')).rows).toEqual([
      ['none'],
    ])
  })

  // About 40 s and several GB: `SIDEGRES_HEAVY_TESTS=1`, under a memory cap.
  it.runIf(process.env.SIDEGRES_HEAVY_TESTS === '1')('survives a failing 100 MB statement', { timeout: 300_000 }, async () => {
    const client = await connect()
    const result = await client.query(`SELECT SELECT ${'a,'.repeat(50 * 1024 * 1024)}`)
    expect(result.errors).toEqual(['syntax error at or near "SELECT"'])
    expect((await client.query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
  })
})
