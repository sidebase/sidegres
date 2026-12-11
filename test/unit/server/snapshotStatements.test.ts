import { describe, expect, it } from 'vitest'
import { snapshotEffect } from '../../../src/server/snapshotStatements.ts'

describe('snapshotEffect', () => {
  it.each([
    'SELECT 1',
    'BEGIN; INSERT INTO t VALUES (1)',
    '(SELECT 1)',
    'with x AS (SELECT 1) SELECT * FROM x',
    'SET LOCAL a.b = 1; table t',
    'SELECT 1; BEGIN; SELECT 2',
    'SELECT 1; BEGIN',
    'COMMIT; BEGIN; SELECT 1',
  ])('is taken for %s', (sql) => {
    expect(snapshotEffect(sql)).toBe('taken')
  })

  it.each([
    'COMMIT',
    'COMMIT; BEGIN',
    'SELECT 1; COMMIT; BEGIN',
    'BEGIN; SELECT 1; COMMIT; START TRANSACTION',
    'SELECT 1; ROLLBACK; BEGIN ISOLATION LEVEL SERIALIZABLE',
    'ROLLBACK TO SAVEPOINT a',
  ])('is ended for %s', (sql) => {
    expect(snapshotEffect(sql)).toBe('ended')
  })

  it.each([
    'BEGIN',
    'START TRANSACTION ISOLATION LEVEL SERIALIZABLE',
    `SET LOCAL lock_timeout TO '1s'; SAVEPOINT a; SHOW search_path`,
    `LISTEN select`,
    `select 'open`,
  ])('is unchanged for %s', (sql) => {
    expect(snapshotEffect(sql)).toBe('unchanged')
  })
})
