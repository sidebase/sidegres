import { describe, expect, it } from 'vitest'
import { readStartupSettings, splitOptions } from '../../../src/server/startupSettings.ts'

describe('splitOptions', () => {
  it.each([
    [
      '-c a=1 -c b=2',
      ['-c', 'a=1', '-c', 'b=2'],
    ],
    [
      '  --x=1\t-cy=2  ',
      ['--x=1', '-cy=2'],
    ],
    [
      '-c app.name=a\\ b\\\\c',
      ['-c', 'app.name=a b\\c'],
    ],
    ['', []],
  ])('splits %j', (options, words) => {
    expect(splitOptions(options)).toEqual(words)
  })
})

describe('readStartupSettings', () => {
  it('reads options, then parameters, which win', () => {
    expect(readStartupSettings({
      'user': 'postgres',
      'database': 'postgres',
      'application_name': 'app',
      'DateStyle': 'ISO',
      'options': '-c search_path=x --statement-timeout=5s -cdatestyle=German -c idle_session_timeout=1s',
      'idle_in_transaction_session_timeout': '0',
      'client_encoding': 'UTF8',
      '_pq_.x': '1',
    })).toEqual({
      settings: new Map([
        ['search_path', 'x'],
        ['statement_timeout', '5s'],
        ['datestyle', 'ISO'],
        ['application_name', 'app'],
      ]),
      idleTimeouts: new Map([
        ['idle_in_transaction_session_timeout', 0],
        ['idle_session_timeout', 1000],
      ]),
      clientEncoding: 'UTF8',
    })
  })

  it('takes client_encoding from options too', () => {
    expect(readStartupSettings({ options: '-c client_encoding=LATIN1' })).toMatchObject({ clientEncoding: 'LATIN1' })
  })

  it.each([
    [
      { options: '-c max_stack_depth=2MB' },
      '0A000',
    ],
    [
      { temp_file_limit: '-1' },
      '0A000',
    ],
    [
      { transaction_timeout: '1s' },
      '0A000',
    ],
    [
      { options: '-c idle_session_timeout=-5' },
      '22023',
    ],
    [
      { options: 'search_path=x' },
      '42601',
    ],
    [
      { options: '-c' },
      '42601',
    ],
    [
      { options: '-c =1' },
      '42601',
    ],
    [
      { options: '-c a=1 -c bad"name=1' },
      '42704',
    ],
  ])('refuses %j with %s', (params, code) => {
    expect(readStartupSettings(params)).toMatchObject({ code })
  })

  it('lets a timeout of 0 through, as pg_dump sets it', () => {
    expect(readStartupSettings({ options: '-c transaction_timeout=0' })).toMatchObject({
      settings: new Map([
        ['transaction_timeout', '0'],
      ]),
    })
  })
})
