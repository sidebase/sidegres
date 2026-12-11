import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createPGlite } from '../../../src/database/index.ts'

const opened: Array<{ close: () => Promise<void> }> = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map(entry => entry.close()))
})

describe('encoding conversions', () => {
  it('fails every path to a conversion PGlite cannot run with an ordinary error, and the engine lives on', async () => {
    const { pglite } = await createPGlite()
    opened.push(pglite)
    // Paths the statement guards cannot see: aliases of the internal functions, SQL built at run time, COPY in a body.
    for (const sql of [
      `select convert_to('é', 'LATIN1')`,
      `select convert_from('\\x82a0'::bytea, 'SJIS')`,
      `create function myconv(text, name) returns bytea language internal strict as 'pg_convert_to'; select myconv('é', 'LATIN1')`,
      `create function myconv2(bytea, name, name) returns bytea language internal strict as 'pg_convert'; select myconv2('\\xc3a9', 'UTF8', 'WIN1252')`,
      `create function myconv3(bytea, name) returns text language internal strict as 'pg_convert_from'; select myconv3('\\x82a0', 'SJIS')`,
      `do $$ begin execute 'select conv' || 'ert_to(''é'', ''LATIN1'')'; end $$`,
      `copy (select 'é') to '/tmp/conversion.csv' (encoding 'latin1')`,
      `do $$ begin execute 'copy (select ''é'') to ''/tmp/conversion.csv'' (encoding ''latin1'')'; end $$`,
    ]) {
      await expect(pglite.exec(sql), sql).rejects.toMatchObject({ code: '42883' })
      expect((await pglite.query<{ one: number }>('select 1 as one')).rows).toEqual([
        { one: 1 },
      ])
    }
    expect((await pglite.query<{ text: string }>(`select convert_from('\\xe9'::bytea, 'LATIN1') as text`)).rows).toEqual([
      { text: 'é' },
    ])
  })

  it('turns them off once: a restart of the same data directory writes nothing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sidegres-conversions-'))
    opened.push({
      close: () => rm(dir, { recursive: true, force: true }),
    })
    const first = await createPGlite({ dataDir: dir })
    const defaults = async (instance: typeof first) => (await instance.pglite.query<{ n: number }>('select count(*)::int as n from pg_conversion where condefault')).rows[0]?.n
    expect(await defaults(first)).toBe(1)
    await first.pglite.close()
    const second = await createPGlite({ dataDir: dir })
    opened.push(second.pglite)
    expect(await defaults(second)).toBe(1)
  })
})
