import { describe, expect, it } from 'vitest'
import { formatIdleTimeout, idleTimeoutChanges, parseIdleTimeoutStatement, readIdleTimeout } from '../../../src/server/idleTimeouts.ts'

describe('parseIdleTimeoutStatement', () => {
  it.each([
    [
      `SET idle_session_timeout = '500ms'`,
      { kind: 'set', setting: 'idle_session_timeout', value: '500ms' },
    ],
    [
      `set session idle_in_transaction_session_timeout to 1000;`,
      { kind: 'set', setting: 'idle_in_transaction_session_timeout', value: '1000' },
    ],
    [
      `SET "idle_session_timeout" = '1s'`,
      { kind: 'set', setting: 'idle_session_timeout', value: '1s' },
    ],
    [
      `SET IDLE_SESSION_TIMEOUT TO DEFAULT`,
      { kind: 'set', setting: 'idle_session_timeout', value: null },
    ],
    [
      `SET idle_session_timeout = -1`,
      { kind: 'set', setting: 'idle_session_timeout', value: '-1' },
    ],
    [
      `SET idle_session_timeout = on`,
      { kind: 'set', setting: 'idle_session_timeout', value: 'on' },
    ],
    [
      `/* c */ SHOW idle_session_timeout`,
      { kind: 'show', setting: 'idle_session_timeout' },
    ],
    [
      `reset idle_in_transaction_session_timeout ;`,
      { kind: 'reset', setting: 'idle_in_transaction_session_timeout' },
    ],
  ])('reads %j', (sql, expected) => {
    expect(parseIdleTimeoutStatement(sql)).toEqual(expected)
  })

  it.each([
    `SET LOCAL idle_session_timeout = '1s'`,
    `SET idle_session_timeout = '1s'; SELECT 1`,
    `SET idle_session_timeout = '1s', '2s'`,
    `SET "IDLE_SESSION_TIMEOUT" = '1s'`,
    `SET idle_session_timeout = $1`,
    `SET statement_timeout = '1s'`,
    `SHOW ALL`,
    `RESET ALL`,
    `SELECT set_config('idle_session_timeout', '1s', false)`,
    `SET idle_session_timeout = 'unterminated`,
    ``,
  ])('leaves %j alone', (sql) => {
    expect(parseIdleTimeoutStatement(sql)).toBeNull()
  })
})

describe('idleTimeoutChanges', () => {
  const both = [
    ['idle_in_transaction_session_timeout', 'default'],
    ['idle_session_timeout', 'default'],
  ]
  it.each([
    ['RESET ALL', both],
    ['discard all;', both],
    ['SELECT 1; RESET ALL', both],
    [
      `SET statement_timeout = 0; SET idle_in_transaction_session_timeout = 0; SET client_encoding = 'UTF8'`,
      [
        ['idle_in_transaction_session_timeout', 'off'],
      ],
    ],
    [
      `SET idle_session_timeout TO '0ms'; SELECT 1`,
      [
        ['idle_session_timeout', 'off'],
      ],
    ],
    [
      `SET SESSION idle_session_timeout = DEFAULT; RESET idle_in_transaction_session_timeout`,
      [
        ['idle_session_timeout', 'default'],
        ['idle_in_transaction_session_timeout', 'default'],
      ],
    ],
    [`SET idle_session_timeout = '1s'; SELECT 1`, []],
    [`SET LOCAL idle_session_timeout = 0`, []],
    ['DISCARD PLANS', []],
    [`SELECT 'unterminated`, []],
  ])('reads what %j does', (sql, changes) => {
    expect(idleTimeoutChanges(sql).flatMap(statement => statement.changes)).toEqual(changes)
  })

  it('keeps one entry per statement, marking ROLLBACK TO', () => {
    expect(idleTimeoutChanges('SELECT 1;; RESET ALL; ROLLBACK TO SAVEPOINT a')).toEqual([
      { changes: [], rollbackToSavepoint: false },
      { changes: both, rollbackToSavepoint: false },
      { changes: [], rollbackToSavepoint: true },
    ])
  })
})

describe('readIdleTimeout', () => {
  it('reads durations like Postgres', () => {
    expect(readIdleTimeout('idle_session_timeout', '500ms')).toEqual({ ms: 500 })
    expect(readIdleTimeout('idle_session_timeout', '2min')).toEqual({ ms: 120_000 })
    expect(readIdleTimeout('idle_session_timeout', '0')).toEqual({ ms: 0 })
    expect(readIdleTimeout('idle_session_timeout', '+5')).toEqual({ ms: 5 })
  })

  it('answers invalid and out-of-range values with Postgres\'s errors', () => {
    expect(readIdleTimeout('idle_session_timeout', 'abc')).toEqual({ error: 'invalid value for parameter "idle_session_timeout": "abc"' })
    expect(readIdleTimeout('idle_session_timeout', '-1')).toEqual({ error: '-1 ms is outside the valid range for parameter "idle_session_timeout" (0 .. 2147483647)' })
    expect(readIdleTimeout('idle_session_timeout', '30d')).toEqual({ error: '2592000000 ms is outside the valid range for parameter "idle_session_timeout" (0 .. 2147483647)' })
  })
})

describe('formatIdleTimeout', () => {
  it.each([
    [0, '0'],
    [500, '500ms'],
    [1000, '1s'],
    [1500, '1500ms'],
    [120_000, '2min'],
    [7_200_000, '2h'],
    [86_400_000, '1d'],
  ])('shows %d as %s', (ms, shown) => {
    expect(formatIdleTimeout(ms)).toBe(shown)
  })
})
