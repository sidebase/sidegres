import { expect, it } from 'vitest'
import { isLoopback } from '../../../src/server/index.ts'

it('treats only loopback addresses as safe', () => {
  expect([
    '127.0.0.1',
    '127.1.2.3',
    '::1',
    'localhost',
  ].every(isLoopback)).toBe(true)
  expect([
    '0.0.0.0',
    '::',
    '192.168.1.5',
    '10.0.0.1',
  ].some(isLoopback)).toBe(false)
})
