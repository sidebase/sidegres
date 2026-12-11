import { describe, expect, it } from 'vitest'
import { EXTENSION_REGISTRY, extensionNames, loadExtensions } from '../../../src/database/index.ts'
import { SidegresError } from '../../../src/errors.ts'

describe('extension registry', () => {
  it('holds the 34 contrib modules of PGlite', () => {
    expect(EXTENSION_REGISTRY.size).toBe(34)
    for (const [name, entry] of EXTENSION_REGISTRY) {
      expect(entry).toEqual({ module: `@electric-sql/pglite/contrib/${name}`, export: name })
    }
  })

  it('imports every entry as a PGlite extension', async () => {
    const loaded = await loadExtensions(extensionNames())
    expect(Object.keys(loaded).sort()).toEqual(extensionNames().sort())
    for (const extension of Object.values(loaded)) {
      expect(typeof extension.setup).toBe('function')
    }
  })

  it('rejects an unknown name with EXTENSION_UNKNOWN listing the valid names', async () => {
    const error = await loadExtensions(['pg_trgm', 'vector']).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SidegresError)
    expect(error).toMatchObject({ code: 'EXTENSION_UNKNOWN' })
    expect(String(error)).toContain('vector')
    expect(String(error)).toContain('pg_trgm, pg_visibility')
  })
})
