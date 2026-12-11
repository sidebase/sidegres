import { describe, expect, it } from 'vitest'
import { connectionError } from '../../../src/control/client.ts'

function systemError(code: string) {
  return Object.assign(new Error(code), { code })
}

describe('connectionError', () => {
  it.each([
    'ENOENT',
    'ECONNREFUSED',
    'ENOTSOCK',
    'ECONNRESET',
    'EPIPE',
  ])('maps %s to NOT_RUNNING', (code) => {
    expect(connectionError(systemError(code), '/s')).toMatchObject({
      code: 'NOT_RUNNING',
      details: { path: '/s' },
    })
  })

  it('maps other errors to CONTROL_INVALID', () => {
    expect(connectionError(systemError('EACCES'), '/s')).toMatchObject({ code: 'CONTROL_INVALID' })
  })
})
