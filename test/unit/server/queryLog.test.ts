import type { FrontendMessage } from '../../../src/protocol/index.ts'
import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { BackendMessageType, errorResponse, FrontendMessageType, message, TARGET_STATEMENT } from '../../../src/protocol/index.ts'
import { connectLine, EVICTED_SUMMARY, queryLine, QueryTracker, redactLiterals, shortSql } from '../../../src/server/queryLog.ts'

const raw = Buffer.alloc(0)
const rest = Buffer.alloc(0)

function query(sql: string): FrontendMessage {
  return {
    type: FrontendMessageType.Query,
    sql,
    raw,
    body: raw,
  }
}
function parse(statement: string, sql: string): FrontendMessage {
  return {
    type: FrontendMessageType.Parse,
    statement,
    sql,
    rest,
    raw,
    body: raw,
  }
}
function bind(portal: string, statement: string): FrontendMessage {
  return {
    type: FrontendMessageType.Bind,
    portal,
    statement,
    rest,
    raw,
    body: raw,
  }
}
function describeStatement(name: string): FrontendMessage {
  return {
    type: FrontendMessageType.Describe,
    target: TARGET_STATEMENT,
    name,
    rest,
    raw,
    body: raw,
  }
}
function closeStatement(name: string): FrontendMessage {
  return {
    type: FrontendMessageType.Close,
    target: TARGET_STATEMENT,
    name,
    rest,
    raw,
    body: raw,
  }
}
function execute(portal: string): FrontendMessage {
  return {
    type: FrontendMessageType.Execute,
    portal,
    rest,
    raw,
    body: raw,
  }
}
const syncMessage: FrontendMessage = { type: FrontendMessageType.Sync, raw, body: raw }
const ACCEPTED = Buffer.concat([
  message(BackendMessageType.ParseComplete),
  message(BackendMessageType.BindComplete),
])

/** Observes `msg`, then completes it like the backend: accepted, or rejected with an error. */
function send(tracker: QueryTracker, msg: FrontendMessage, accepted = true) {
  const sql = tracker.observe(msg)
  tracker.completed(msg, accepted
    ? ACCEPTED
    : errorResponse('rejected'))
  return sql
}

describe('debug query lines', () => {
  it('formats the connect line', () => {
    expect(connectLine('load-test', 'main')).toBe('connected · load-test · main')
    expect(connectLine('', 'shadow')).toBe('connected · shadow')
    expect(connectLine('a\u001B[31mb', 'main')).toBe('connected · a\\u001b[31mb · main')
  })

  it('formats a query line with the rounded duration', () => {
    expect(queryLine('INSERT INTO load_test (note) VALUES ($1)', 2.4)).toBe('2ms INSERT INTO load_test (note) VALUES ($1)')
  })

  it('collapses multi-line SQL', () => {
    expect(shortSql('  SELECT *\n  FROM users\r\n\tWHERE id = $1  ')).toBe('SELECT * FROM users WHERE id = $1')
  })

  it('cuts long SQL to 100 characters with an ellipsis', () => {
    const cut = shortSql(`SELECT ${'x, '.repeat(60)}1`)
    expect(cut).toHaveLength(100)
    expect(cut.endsWith('…')).toBe(true)
    expect(shortSql('x'.repeat(100))).toBe('x'.repeat(100))
  })

  it('scans only the start of a huge statement and never cuts an escape or a surrogate pair', () => {
    expect(shortSql(`SELECT ${'x'.repeat(10_000_000)}`)).toBe(`SELECT ${'x'.repeat(92)}…`)
    const escaped = shortSql(`${'a'.repeat(95)}\u0001bcdef`)
    expect(escaped).toBe(`${'a'.repeat(95)}…`)
    expect(shortSql(`SELECT${' '.repeat(500)}1`)).toBe('SELECT…')
    // Exactly 100 after collapsing, but cut before the scan: still at most 100 with the `…`.
    const hundred = shortSql(`${'a'.repeat(100)}${' '.repeat(400)}b`)
    expect(hundred).toHaveLength(100)
    expect(hundred.endsWith('…')).toBe(true)
    const emoji = shortSql(`${'a'.repeat(98)}😀😀`)
    expect(emoji).toBe(`${'a'.repeat(98)}…`)
  })

  it('escapes control characters', () => {
    expect(shortSql('SELECT "\u001B[2J\u0000"')).toBe('SELECT "\\u001b[2J\\u0000"')
  })

  it('redacts string literals, also cut open by the scan, and keeps identifiers and parameters', () => {
    expect(shortSql(`ALTER ROLE app PASSWORD 'hunter2'`)).toBe(`ALTER ROLE app PASSWORD '…'`)
    expect(shortSql(`SELECT 'it''s', E'a\\'b', x FROM t WHERE y = $1`)).toBe(`SELECT '…', '…', x FROM t WHERE y = $1`)
    expect(shortSql(`SELECT $$secret$$, $tag$a $$ b$tag$, "it's" FROM "t"`)).toBe(`SELECT '…', '…', "it's" FROM "t"`)
    expect(shortSql(`SELECT 'multi\nline\nsecret' -- it's\n, 1`)).toBe(`SELECT '…' -- it's , ?`)
    expect(shortSql(`SELECT price$$ FROM type`)).toBe(`SELECT price$$ FROM type`)
    expect(shortSql(`SELECT $ü$secret$ü$, 1`)).toBe(`SELECT '…', ?`)
    expect(shortSql(`SELECT $标签$secret$标签$, $t😀$secret$t😀$`)).toBe(`SELECT '…', '…'`)
    expect(shortSql(`SELECT $1, $2::int`)).toBe(`SELECT $1, $2::int`)
    expect(shortSql(`SELECT $\u0001$secret$\u0001$`)).toBe(`SELECT '…'`)
    expect(shortSql(`SELECT prïce$$ FROM t`)).toBe(`SELECT prïce$$ FROM t`)
    expect(shortSql(`INSERT INTO t VALUES ('${'x'.repeat(1000)}')`)).toBe(`INSERT INTO t VALUES ('…'…`)
  })

  it('keeps block comments, nested too, and quotes inside them do not shift the scan', () => {
    expect(redactLiterals(`SELECT /* it's */ 'secret'`)).toBe(`SELECT /* it's */ '…'`)
    expect(redactLiterals(`SELECT /* a /* it's */ b' */ 'secret', 1`)).toBe(`SELECT /* a /* it's */ b' */ '…', ?`)
    expect(redactLiterals(`SELECT 1 /* open 'secret'`)).toBe(`SELECT ? /*…`)
    expect(redactLiterals(`SELECT "it's /*" , 'secret'`)).toBe(`SELECT "it's /*" , '…'`)
    expect(redactLiterals(`SELECT 1 -- /* '\n, 'secret'`)).toBe(`SELECT ? -- /* '\n, '…'`)
    // Postgres ends a line comment at CR too.
    expect(redactLiterals(`SELECT 1 -- x\r, 'secret'`)).toBe(`SELECT ? -- x\r, '…'`)
  })

  it('fails closed on what it cannot read: the rest is hidden', () => {
    expect(redactLiterals(`SELECT "open, 'secret'`)).toBe(`SELECT "…`)
    // `\\` is an escaped backslash: the quote after it closes.
    expect(redactLiterals(`SELECT E'a\\\\', 'b' || 'secret`)).toBe(`SELECT '…', '…' || '…'`)
    expect(redactLiterals(`SELECT $x secret`)).toBe(`SELECT '…'`)
    expect(redactLiterals(`SELECT $a$ secret`)).toBe(`SELECT '…'`)
    // standard_conforming_strings off: `\'` would not close, so nothing after it shows.
    expect(redactLiterals(`SELECT 'a\\' , 'secret'`)).toBe(`SELECT '…'`)
  })

  it('reads $ and E\' after a number or a parameter as quotes, not as part of a name', () => {
    expect(redactLiterals(`SELECT 1$$secret$$`)).toBe(`SELECT ?'…'`)
    expect(redactLiterals(`SELECT $1$$secret$$`)).toBe(`SELECT $1'…'`)
    expect(redactLiterals(`SELECT 1E'a\\'secret'`)).toBe(`SELECT ?'…'`)
    expect(redactLiterals(`SELECT price$$, x1$y`)).toBe(`SELECT price$$, x1$y`)
    expect(redactLiterals(`SELECT _a$$`)).toBe(`SELECT _a$$`)
  })

  it('hides numeric constants like pg_stat_statements, but not digits of names or parameters', () => {
    expect(redactLiterals('UPDATE pgbench_accounts SET abalance = abalance + 3104 WHERE aid = 11530;')).toBe('UPDATE pgbench_accounts SET abalance = abalance + ? WHERE aid = ?;')
    expect(redactLiterals('SELECT x1, t2.col3, $1, -5, 1.5e-3, .5, 5., 0x1F, 0o17, 0b101, 1_000_000, 2E10 FROM t9')).toBe('SELECT x1, t2.col3, $1, -?, ?, ?, ?, ?, ?, ?, ?, ? FROM t9')
    expect(redactLiterals(`SELECT a[1:2], $a1$x$a1$, interval '3 days', '42'::int`)).toBe(`SELECT a[?:?], '…', interval '…', '…'::int`)
  })
})

describe('redactLiterals properties', () => {
  // Deterministic: the same cases on every run.
  // mulberry32: an LCG's low bits repeat too soon, so some separator and literal pairs never met.
  function random(seed: number) {
    let state = seed >>> 0
    return (limit: number) => {
      state = (state + 0x6D2B79F5) >>> 0
      let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
      return ((mixed ^ (mixed >>> 14)) >>> 0) % limit
    }
  }
  const MARK = 'Zq9SECRET'

  it('hides quotes after a number or parameter followed by name characters', () => {
    for (const sql of [
      'SELECT 1x$$secret$$',
      'SELECT 1e$$secret$$',
      'SELECT 1_$$secret$$',
      'SELECT $1_$$secret$$',
      'SELECT 1a$t$secret$t$',
      'SELECT 1.5_$q$secret$q$',
    ])
      expect(redactLiterals(sql), sql).not.toContain('secret')
    const next = random(45)
    const starts = [
      '1',
      '1.5',
      '$1',
      '0x1F',
      '12',
      '.5',
      '1e3',
    ]
    const quotes = [
      `$$${MARK}$$`,
      `$t$${MARK}$t$`,
      `$a1$${MARK}$a1$`,
      `E'${MARK}'`,
    ]
    for (let run = 0; run < 2000; run++) {
      let sql = `SELECT ${[' ', '(', ',', '+'][next(4)]}${starts[next(starts.length)]}`
      for (let count = next(6); count > 0; count--)
        sql += 'xeE_a1$'[next(7)]
      sql += quotes[next(quotes.length)]
      expect(redactLiterals(sql), sql).not.toContain(MARK)
    }
  })
  const NASTY = [
    `'`,
    `''`,
    '"',
    '$',
    '$$',
    '$a$',
    '\\',
    '/*',
    '*/',
    '--',
    '\n',
    ' ',
    'ü',
    '😀',
    'E',
    ';',
    'x',
  ]
  const AROUND = [
    ' ',
    ', ',
    ` -- it's\n`,
    ` -- it's\r`,
    ` -- it's\r\n`,
    ` /* ' " $$ */ `,
    ` "id""'x" `,
    ' $1 ',
    ' price$$ ',
    ` /* a /* b */ ' */ `,
    '\n',
    // Right before the literal: a number, a parameter or a parenthesis does not make `$` or `E'` part of a name.
    ' 1',
    ' $1',
    ' (1)',
    ',1',
  ]

  function content(next: (limit: number) => number) {
    let text = ''
    for (let count = next(6); count > 0; count--)
      text += NASTY[next(NASTY.length)]
    text += MARK
    for (let count = next(6); count > 0; count--)
      text += NASTY[next(NASTY.length)]
    return text
  }

  /** `plainBackslash: false`: no `\` in plain literals, where `\'` hides the rest (fails closed). */
  function literal(next: (limit: number) => number, plainBackslash: boolean) {
    const text = content(next)
    switch (next(4)) {
      case 0:
        return `'${(plainBackslash
          ? text
          : text.replaceAll('\\', '')).replaceAll(`'`, `''`)}'`
      case 1:
        return `E'${text.replaceAll('\\', '\\\\').replaceAll(`'`, `\\'`)}'`
      case 2:
        return `$$${text.replaceAll('$', '')}$$`
      default:
        return `$tag_ü$${text.replaceAll('$', '')}$tag_ü$`
    }
  }

  /** Numeric constants carry `NUMBER_MARK`: it must never show either. */
  const NUMBERS = [
    '98765',
    '98765.4',
    '.98765',
    '98765e3',
    '9_8765',
    '0x98765',
    '98765E-2',
    '98765.',
  ]
  const NUMBER_MARK = '8765'

  function statement(seed: number, plainBackslash = true) {
    const next = random(seed)
    let sql = 'SELECT'
    for (let count = 1 + next(4); count > 0; count--) {
      sql += `${AROUND[next(AROUND.length)]}${literal(next, plainBackslash)}`
      if (next(2) === 0)
        sql += `${[' + ', ' -', ',', '['][next(4)]}${NUMBERS[next(NUMBERS.length)]}`
    }
    return `${sql}${AROUND[next(AROUND.length)]}FROM t`
  }

  it(`never shows a literal's contents, whole or cut at any point`, () => {
    for (let seed = 1; seed <= 600; seed++) {
      const sql = statement(seed)
      expect(redactLiterals(sql), sql).not.toContain(MARK)
      expect(redactLiterals(sql), sql).not.toContain(NUMBER_MARK)
      expect(shortSql(sql), sql).not.toContain(MARK)
      for (let cut = 0; cut < sql.length; cut++) {
        const part = sql.slice(0, cut)
        expect(redactLiterals(part), part).not.toContain(MARK.slice(0, 4))
      }
    }
  })

  it('keeps the text around literals', () => {
    for (let seed = 1; seed <= 100; seed++) {
      const out = redactLiterals(statement(seed, false))
      expect(out.startsWith('SELECT')).toBe(true)
      expect(out.endsWith('FROM t')).toBe(true)
    }
  })
})

describe('query tracker', () => {
  it('returns the SQL of a simple query', () => {
    expect(send(new QueryTracker(), query('SELECT c1'))).toBe('SELECT c1')
  })

  it('keeps only summaries and at most 1000 statements and portals, dropping the oldest', () => {
    const tracker = new QueryTracker()
    send(tracker, parse('s0', `SELECT '${'x'.repeat(10_000)}', ${'y, '.repeat(100)}1`))
    send(tracker, bind('p0', 's0'))
    const summary = send(tracker, execute('p0'))
    expect(summary).toBe(`SELECT '…'…`)
    for (let index = 1; index <= 1000; index++) {
      send(tracker, parse(`s${index}`, `SELECT c${index}`))
      send(tracker, bind(`p${index}`, `s${index}`))
    }
    // Still logged (with its duration), just without its SQL.
    expect(send(tracker, execute('p0'))).toBe(EVICTED_SUMMARY)
    expect(send(tracker, execute('p1'))).toBe('SELECT c1')
    send(tracker, bind('again', 's0'))
    expect(send(tracker, execute('again'))).toBe(EVICTED_SUMMARY)
    expect(send(tracker, execute('never-bound'))).toBeUndefined()
    send(tracker, bind('again', 's1'))
    expect(send(tracker, execute('again'))).toBe('SELECT c1')
    send(tracker, query('DISCARD ALL'))
    expect(send(tracker, execute('p0'))).toBeUndefined()
    send(tracker, bind('again', 's0'))
    expect(send(tracker, execute('again'))).toBeUndefined()
  })

  it('clears an eviction mark on re-Parse and Close, and keeps the marks capped', () => {
    const tracker = new QueryTracker()
    const ran = (statement: string) => {
      send(tracker, bind('p', statement))
      return send(tracker, execute('p'))
    }
    // 1500 statements: s0 to s499 are evicted and marked.
    for (let index = 0; index < 1500; index++)
      send(tracker, parse(`s${index}`, `SELECT c${index}`))
    expect(ran('s0')).toBe(EVICTED_SUMMARY)
    send(tracker, parse('s0', 'SELECT again'))
    expect(ran('s0')).toBe('SELECT again')
    send(tracker, closeStatement('s1'))
    expect(ran('s1')).toBeUndefined()
    // 1000 more evict 1000 more: the marks stay capped at 1000, the oldest go.
    for (let index = 1500; index < 2500; index++)
      send(tracker, parse(`s${index}`, `SELECT c${index}`))
    expect(ran('s2')).toBeUndefined()
    expect(ran('s1400')).toBe(EVICTED_SUMMARY)
  })

  it('returns the SQL once per execute and nothing for Parse, Bind, Describe or Sync', () => {
    const tracker = new QueryTracker()
    const sql = 'INSERT INTO load_test (note) VALUES ($1)'
    const results = [
      parse('', sql),
      describeStatement(''),
      bind('', ''),
      execute(''),
      syncMessage,
      bind('', ''),
      execute(''),
      syncMessage,
    ].map(msg => send(tracker, msg))
    expect(results).toEqual([
      undefined,
      undefined,
      undefined,
      sql,
      undefined,
      undefined,
      sql,
      undefined,
    ])
  })

  it('follows named statements and portals', () => {
    const tracker = new QueryTracker()
    send(tracker, parse('s1', 'SELECT c1'))
    send(tracker, parse('s2', 'SELECT c2'))
    send(tracker, bind('p', 's2'))
    expect(send(tracker, execute('p'))).toBe('SELECT c2')
    send(tracker, closeStatement('s1'))
    send(tracker, bind('p', 's1'))
    expect(send(tracker, execute('p'))).toBeUndefined()
  })

  it('keeps the earlier statement and portal when the backend rejects a Parse or Bind', () => {
    const tracker = new QueryTracker()
    send(tracker, parse('s', 'SELECT c1'))
    send(tracker, parse('s2', 'SELECT c2'))
    send(tracker, bind('', 's'))
    send(tracker, parse('s', 'SELECT broken'), false)
    send(tracker, bind('', 's2'), false)
    expect(send(tracker, execute(''))).toBe('SELECT c1')
    send(tracker, bind('p', 's'))
    expect(send(tracker, execute('p'))).toBe('SELECT c1')
  })

  it('forgets portals at the end of a transaction and statements on DEALLOCATE ALL', () => {
    const tracker = new QueryTracker()
    send(tracker, parse('s', 'SELECT c1'))
    send(tracker, bind('', 's'))
    tracker.transactionEnded()
    expect(send(tracker, execute(''))).toBeUndefined()
    send(tracker, query('DEALLOCATE ALL'))
    send(tracker, bind('', 's'))
    expect(send(tracker, execute(''))).toBeUndefined()
  })

  it('forgets a statement on DEALLOCATE [PREPARE] name, folded like Postgres, and everything on DISCARD ALL', () => {
    const tracker = new QueryTracker()
    const ran = (statement: string) => {
      send(tracker, bind('', statement))
      return send(tracker, execute(''))
    }
    send(tracker, parse('s1', 'SELECT c1'))
    send(tracker, parse('S2', 'SELECT c2'))
    send(tracker, parse('s3', 'SELECT c3'))
    send(tracker, query('DEALLOCATE S1;'))
    expect(ran('s1')).toBeUndefined()
    expect(ran('S2')).toBe('SELECT c2')
    send(tracker, query('deallocate prepare "S2"'))
    expect(ran('S2')).toBeUndefined()
    expect(ran('s3')).toBe('SELECT c3')
    send(tracker, bind('p', 's3'))
    send(tracker, query('DISCARD ALL'))
    expect(send(tracker, execute('p'))).toBeUndefined()
    expect(ran('s3')).toBeUndefined()
  })

  it('a rejected DISCARD ALL or DEALLOCATE forgets nothing', () => {
    const tracker = new QueryTracker()
    send(tracker, parse('s', 'SELECT c1'))
    send(tracker, bind('p', 's'))
    send(tracker, query('DISCARD ALL'), false)
    send(tracker, query('DEALLOCATE s'), false)
    send(tracker, query('DEALLOCATE ALL'), false)
    expect(send(tracker, execute('p'))).toBe('SELECT c1')
    send(tracker, bind('', 's'))
    expect(send(tracker, execute(''))).toBe('SELECT c1')
  })
})
