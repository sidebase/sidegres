import { describe, expect, it } from 'vitest'
import { ListenChannels, listenStatements } from '../../../src/server/listenChannels.ts'

const none = { ops: [], rollbackToSavepoint: false }

function only(...ops: ReturnType<typeof listenStatements>[number]['ops']) {
  return { ops, rollbackToSavepoint: false }
}

describe('listenStatements', () => {
  it('reads LISTEN, UNLISTEN and DISCARD ALL statements in order', () => {
    expect(listenStatements(`LISTEN Jobs; select 1; unlisten "Mixed""Case"; UNLISTEN *; discard all; discard temp`)).toEqual([
      only({ kind: 'listen', channel: 'jobs' }),
      none,
      only({ kind: 'unlisten', channel: 'Mixed"Case' }),
      only({ kind: 'unlistenAll' }),
      only({ kind: 'unlistenAll' }),
      none,
    ])
  })

  it('skips words that do not start a statement, comments and function bodies', () => {
    expect(listenStatements(`select 'listen a'; /* listen b */ select listen from t; do $$ begin execute 'listen c'; end $$`)).toEqual([
      none,
      none,
      none,
    ])
    expect(listenStatements(`-- comment\nlisten d`)).toEqual([
      only({ kind: 'listen', channel: 'd' }),
    ])
  })

  it('lists each non-empty statement and marks ROLLBACK TO a savepoint', () => {
    expect(listenStatements(`begin;; listen a; rollback to savepoint s; rollback and chain; abort`)).toEqual([
      none,
      only({ kind: 'listen', channel: 'a' }),
      { ops: [], rollbackToSavepoint: true },
      none,
      none,
    ])
  })

  it('stops at unreadable SQL', () => {
    expect(listenStatements(`listen a; select 'open`)).toEqual([
      only({ kind: 'listen', channel: 'a' }),
    ])
  })

  it('folds only ASCII letters of unquoted names and decodes U& names, as Postgres does for UTF8', () => {
    expect(listenStatements(`LISTEN ÉtéX; LISTEN U&"d\\0061ta"; LISTEN u & "x"; unlisten U&"a" UESCAPE '!'`)).toEqual([
      only({ kind: 'listen', channel: 'Étéx' }),
      only({ kind: 'listen', channel: 'data' }),
      only({ kind: 'listen', channel: 'x' }),
      none,
    ])
  })

  it('truncates channel names to 63 bytes at a character boundary', () => {
    expect(listenStatements(`listen ${'a'.repeat(70)}; listen "${'é'.repeat(31)}ab"`)).toEqual([
      only({
        kind: 'listen',
        channel: 'a'.repeat(63),
      }),
      only({ kind: 'listen', channel: `${'é'.repeat(31)}a` }),
    ])
  })
})

describe('listenChannels', () => {
  it('tracks channels per connection', () => {
    const channels = new ListenChannels()
    const first = {}
    const second = {}
    expect(channels.record(first, [
      { kind: 'listen', channel: 'a' },
      { kind: 'listen', channel: 'b' },
    ])).toBe(false)
    channels.record(second, [
      { kind: 'listen', channel: 'a' },
    ])
    expect(channels.listens(first, 'b')).toBe(true)
    expect(channels.listens(second, 'b')).toBe(false)
    expect(channels.channels()).toEqual(['a', 'b'])
    expect(channels.known('a')).toBe(true)
    expect(channels.known('c')).toBe(false)
  })

  it('asks to listen again when an UNLISTEN ends a channel another connection holds', () => {
    const channels = new ListenChannels()
    const first = {}
    const second = {}
    channels.record(first, [
      { kind: 'listen', channel: 'a' },
      { kind: 'listen', channel: 'b' },
    ])
    channels.record(second, [
      { kind: 'listen', channel: 'a' },
    ])
    expect(channels.record(first, [
      { kind: 'unlisten', channel: 'b' },
    ])).toBe(false)
    expect(channels.record(first, [
      { kind: 'unlisten', channel: 'a' },
    ])).toBe(true)
    channels.record(first, [
      { kind: 'listen', channel: 'a' },
    ])
    expect(channels.record(first, [
      { kind: 'unlistenAll' },
    ])).toBe(true)
    expect(channels.listens(first, 'a')).toBe(false)
    expect(channels.listens(second, 'a')).toBe(true)
    expect(channels.record(second, [
      { kind: 'unlistenAll' },
    ])).toBe(false)
    expect(channels.channels()).toEqual([])
  })

  it('returns the channels only a released connection held', () => {
    const channels = new ListenChannels()
    const first = {}
    const second = {}
    channels.record(first, [
      { kind: 'listen', channel: 'shared' },
      { kind: 'listen', channel: 'solo' },
    ])
    channels.record(second, [
      { kind: 'listen', channel: 'shared' },
    ])
    expect(channels.release(first)).toEqual(['solo'])
    expect(channels.release(first)).toEqual([])
    expect(channels.release(second)).toEqual(['shared'])
  })
})
