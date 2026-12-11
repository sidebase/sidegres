import { describe, expect, it } from 'vitest'
import { sqlTokens } from '../../../src/server/sqlTokens.ts'

function kinds(sql: string) {
  return [
    ...sqlTokens(sql),
  ].map(token => token.kind === 'other'
    ? token.text
    : token.kind)
}

describe('sqlTokens', () => {
  it('reads $ and E\' inside a name as part of it, after a number or parameter as quotes', () => {
    expect(kinds(`a$$ x_e'b'`)).toEqual([
      'a$$',
      ' ',
      'x_e',
      'literal',
    ])
    expect(kinds(`1$$b$$ $1E'c'`)).toEqual([
      'number',
      'literal',
      ' ',
      'parameter',
      'literal',
    ])
    expect(kinds(`(a)$$b$$`)).toEqual(['(', 'a', ')', 'literal'])
  })

  it('tokenizes a 5 MB name in linear time', () => {
    const name = `a${'b'.repeat(5 * 1024 * 1024)}`
    const started = performance.now()
    let count = 0
    for (const _token of sqlTokens(`select ${name}$$ E'x'`))
      count++
    expect(count).toBe(5)
    expect(performance.now() - started).toBeLessThan(1000)
  })
})
