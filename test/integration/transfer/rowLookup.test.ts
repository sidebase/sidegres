import type { Queryable } from '../../../src/transfer/index.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { createPGlite } from '../../../src/database/index.ts'
import { selectByPrimaryKey } from '../../../src/transfer/index.ts'

const TIMEOUT_MS = 60_000
const PRIMARY_KEY = [
  { name: 'id', type: 'integer', castable: true },
]
const closers: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(closers.splice(0).map(close => close()))
})

async function table() {
  const { pglite } = await createPGlite()
  closers.push(() => pglite.close())
  await pglite.exec(`CREATE TABLE item (id int PRIMARY KEY, name text); INSERT INTO item VALUES (1, 'one'), (2, 'two')`)
  return pglite
}

/** Fails the key join with `error`, passes everything else through. */
function failingJoin(db: Queryable, error: object): Queryable {
  return {
    query: (sql, params) => sql.includes('unnest($1::text[]) AS keys(k) JOIN')
      ? Promise.reject(Object.assign(new Error('join failed'), error))
      : db.query(sql, params),
  }
}

describe('compare row lookup', () => {
  it('falls back to the scan when the key join fails with a cast error', { timeout: TIMEOUT_MS }, async () => {
    const pglite = await table()

    const rows = await pglite.transaction(tx => selectByPrimaryKey(failingJoin(tx, { code: '22P02' }), '"public"."item"', PRIMARY_KEY, 't.name AS name', ['[2]', '[1]']))

    expect(rows.map(row => row.k).sort()).toEqual(['[1]', '[2]'])
  })

  it('rethrows other errors of the key join', { timeout: TIMEOUT_MS }, async () => {
    const pglite = await table()

    await expect(pglite.transaction(tx => selectByPrimaryKey(failingJoin(tx, { code: '42P01' }), '"public"."item"', PRIMARY_KEY, 't.name AS name', ['[1]'])))
      .rejects
      .toMatchObject({ code: '42P01' })
  })
})
