import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { PGLITE_VERSION } from '../../../src/database/index.ts'

describe('pGLITE_VERSION', () => {
  it('matches the installed @electric-sql/pglite', () => {
    const installed = z.object({
      version: z.string(),
    }).parse(JSON.parse(readFileSync(new URL('../../../node_modules/@electric-sql/pglite/package.json', import.meta.url), 'utf8')))
    expect(PGLITE_VERSION).toBe(installed.version)
  })
})
