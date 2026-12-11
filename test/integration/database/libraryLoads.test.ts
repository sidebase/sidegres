import { afterEach, describe, expect, it } from 'vitest'
import { createPGlite } from '../../../src/database/index.ts'

const opened: Array<{ close: () => Promise<void> }> = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map(entry => entry.close()))
})

describe('library loads', () => {
  it('keeps snowball dictionaries working after a library load failed (dict_snowball is loaded up front)', async () => {
    const { pglite } = await createPGlite()
    opened.push(pglite)
    await expect(pglite.exec(`create subscription sub connection 'host=127.0.0.1 dbname=postgres' publication pub`)).rejects.toThrow(/libpqwalreceiver/)
    const { rows } = await pglite.query<{ v: string }>(`select to_tsvector('german', 'Häuser') as v`)
    expect(rows).toEqual([
      { v: `'haus':1` },
    ])
  })
})
