import assert from 'node:assert/strict'
import pg from 'pg'
import { describe, expect, it, vi } from 'vitest'
import { ShadowDatabases } from '../../../src/prisma/index.ts'
import { useTestServer } from './context.ts'

describe('server: shadow database', () => {
  const { connect, server } = useTestServer()

  it('gives every `prisma-shadow` connection its own empty database', async () => {
    const shadow = await connect('prisma-shadow')
    await shadow.query('CREATE TABLE only_in_shadow (id int)')
    expect((await shadow.query(`SELECT to_regclass('only_in_shadow') IS NOT NULL`)).rows).toEqual([
      ['t'],
    ])

    const main = await connect()
    expect((await main.query(`SELECT to_regclass('only_in_shadow') IS NOT NULL`)).rows).toEqual([
      ['f'],
    ])
    const otherShadow = await connect('prisma-shadow')
    expect((await otherShadow.query(`SELECT to_regclass('only_in_shadow') IS NOT NULL`)).rows).toEqual([
      ['f'],
    ])
    expect((await otherShadow.query(`SELECT to_regclass('users') IS NOT NULL`)).rows).toEqual([
      ['f'],
    ])
  })

  it('closes a failed shadow startup and keeps serving new connections', async () => {
    const { shadowUrl } = server()
    assert.ok(shadowUrl)
    const open = vi.spyOn(ShadowDatabases.prototype, 'create').mockRejectedValueOnce(new Error('shadow setup failed'))
    const shadow = new pg.Client({ connectionString: shadowUrl, connectionTimeoutMillis: 1000 })
    try {
      await expect(shadow.connect()).rejects.toMatchObject({ code: 'XX000', severity: 'FATAL' })
    }
    finally {
      open.mockRestore()
      await shadow.end()
    }
    expect((await (await connect()).query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
    expect((await (await connect('prisma-shadow')).query('SELECT 2')).rows).toEqual([
      ['2'],
    ])
  })
})
