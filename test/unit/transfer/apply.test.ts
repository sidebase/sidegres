import type { PGlite } from '@electric-sql/pglite'
import type { OperationContext } from '../../../src/transfer/index.ts'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPGlite } from '../../../src/database/index.ts'
import { applySql } from '../../../src/transfer/index.ts'

const DIR = fileURLToPath(new URL(`../../.tmp/apply-${process.pid}`, import.meta.url))

const context: OperationContext = {
  signal: new AbortController().signal,
  progress: () => {},
  checkAborted: () => {},
  elapsedMs: () => 0,
}

let pglite: PGlite
let fileCount = 0

beforeAll(async () => {
  await mkdir(DIR, { recursive: true })
  pglite = (await createPGlite()).pglite
})

afterAll(async () => {
  await pglite.close()
  await rm(DIR, { recursive: true, force: true })
})

async function script(sql: string) {
  const file = join(DIR, `${++fileCount}.sql`)
  await writeFile(file, sql)
  return file
}

async function tableExists(name: string) {
  const { rows } = await pglite.query<{ exists: boolean }>('SELECT to_regclass($1) IS NOT NULL AS exists', [name])
  return rows[0]?.exists
}

describe('applySql tolerateSet', () => {
  it('skips failing settings and reports them', async () => {
    const skipped: string[] = []
    const file = await script(`SET no_such_setting = 1;
SET LOCAL statement_timeout = 0;
SELECT pg_catalog.set_config('no_such_setting_either', 'x', false);
SELECT set_config('no_such_third', 'x', false);
CREATE TABLE tolerated (id int);
`)
    const result = await applySql(pglite, file, {
      context,
      tolerateSet: true,
      onSkipped: statement => skipped.push(statement.sql),
    })
    expect(result).toEqual({ statementCount: 2, skippedCount: 3 })
    expect(skipped).toHaveLength(3)
    expect(await tableExists('tolerated')).toBe(true)
  })

  it('aborts on a failing setting without the option', async () => {
    const file = await script('CREATE TABLE strict_set (id int);\nSET no_such_setting = 1;\n')
    await expect(applySql(pglite, file, { context })).rejects.toMatchObject({ code: 'IMPORT_FAILED' })
    expect(await tableExists('strict_set')).toBe(false)
  })

  it('does not tolerate SET TRANSACTION', async () => {
    const file = await script('CREATE TABLE no_tx (id int);\nSET TRANSACTION ISOLATION LEVEL SERIALIZABLE;\n')
    await expect(applySql(pglite, file, { context, tolerateSet: true })).rejects.toMatchObject({ code: 'IMPORT_FAILED' })
    expect(await tableExists('no_tx')).toBe(false)
  })

  it('does not tolerate SET CONSTRAINTS', async () => {
    const file = await script('CREATE TABLE no_constraints (id int);\nSET CONSTRAINTS no_such_constraint DEFERRED;\n')
    await expect(applySql(pglite, file, { context, tolerateSet: true })).rejects.toMatchObject({ code: 'IMPORT_FAILED' })
    expect(await tableExists('no_constraints')).toBe(false)
  })

  it('still aborts on a failing statement that is not a setting', async () => {
    const file = await script('SET no_such_setting = 1;\nCREATE TABLE before_failure (id int);\nINSERT INTO missing_table VALUES (1);\n')
    await expect(applySql(pglite, file, { context, tolerateSet: true })).rejects.toMatchObject({ code: 'IMPORT_FAILED' })
    expect(await tableExists('before_failure')).toBe(false)
  })
})

async function currentSetting(name: string) {
  const { rows } = await pglite.query<{ value: string }>('SELECT coalesce(current_setting($1, true), \'\') AS value', [name])
  return rows[0]?.value
}

describe('applySql settings', () => {
  it('sets values for the transaction only', async () => {
    const file = await script('CREATE TABLE applied_settings AS SELECT current_setting(\'demo.target_date\', true) AS v, current_setting(\'demo.quote\', true) AS q;\n')
    await applySql(pglite, file, {
      context,
      settings: { 'demo.target_date': '2026-01-31', 'demo.quote': 'it\'s; $1' },
    })
    const { rows } = await pglite.query<{ v: string, q: string }>('SELECT v, q FROM applied_settings')
    expect(rows).toEqual([
      { v: '2026-01-31', q: 'it\'s; $1' },
    ])
    expect(await currentSetting('demo.target_date')).toBe('')
  })

  it('drops the values on rollback', async () => {
    const file = await script('CREATE TABLE rolled_settings (id int);\nINSERT INTO missing_table VALUES (1);\n')
    await expect(applySql(pglite, file, {
      context,
      settings: { 'demo.rolled': 'x' },
    })).rejects.toMatchObject({ code: 'IMPORT_FAILED' })
    expect(await currentSetting('demo.rolled')).toBe('')
    expect(await tableExists('rolled_settings')).toBe(false)
  })

  it.each([
    'target_date',
    'Demo.x',
    'demo.',
    '.x',
    'demo.x-y',
    '1demo.x',
    'demo x.y',
    '',
    'demo.bad.',
    'demo.bad..name',
    'demo.bad.123',
  ])('refuses the setting name %j before BEGIN', async (name) => {
    const file = await script('CREATE TABLE invalid_setting (id int);\n')
    await expect(applySql(pglite, file, {
      context,
      settings: { [name]: 'x' },
    })).rejects.toMatchObject({ code: 'USAGE' })
    expect(pglite.isInTransaction()).toBe(false)
    expect(await tableExists('invalid_setting')).toBe(false)
  })

  it('accepts nested custom names', async () => {
    const file = await script('SELECT 1;\n')
    await expect(applySql(pglite, file, {
      context,
      settings: { '_demo.a.b_c1': 'x' },
    })).resolves.toMatchObject({ statementCount: 1 })
  })
})
