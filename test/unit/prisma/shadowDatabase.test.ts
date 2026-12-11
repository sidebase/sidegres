import { describe, expect, it } from 'vitest'
import { DEFAULT_SHADOW_DATABASE, isShadow } from '../../../src/prisma/index.ts'

describe('shadow database', () => {
  it('matches only the configured name and is off with false', () => {
    expect(isShadow(DEFAULT_SHADOW_DATABASE, { shadowDatabase: DEFAULT_SHADOW_DATABASE })).toBe(true)
    expect(isShadow('postgres', { shadowDatabase: DEFAULT_SHADOW_DATABASE })).toBe(false)
    expect(isShadow(undefined, { shadowDatabase: DEFAULT_SHADOW_DATABASE })).toBe(false)
    expect(isShadow('custom', { shadowDatabase: 'custom' })).toBe(true)
    expect(isShadow(DEFAULT_SHADOW_DATABASE, { shadowDatabase: false })).toBe(false)
  })
})
