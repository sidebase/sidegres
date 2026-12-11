import process from 'node:process'
import { isAbsolute, join } from 'pathe'
import { describe, expect, it } from 'vitest'
import { tempHomePath } from '../../../src/home/tempHome.ts'

describe('tempHomePath', () => {
  it('is absolute even with a relative tmp dir', () => {
    const path = tempHomePath('rel/tmp', 'abc')
    expect(isAbsolute(path)).toBe(true)
    expect(path).toBe(join(process.cwd(), 'rel/tmp/sidegres-abc'))
  })
})
