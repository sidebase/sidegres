import { describe, expect, it } from 'vitest'
import { findUnsupportedCopy } from '../../../src/server/copyGuard.ts'

describe('findUnsupportedCopy', () => {
  it('finds COPY FROM STDIN behind comments and in any statement', () => {
    expect(findUnsupportedCopy('copy pg_am from stdin')).toBe('stdin')
    expect(findUnsupportedCopy('/* x */ copy pg_am from stdin')).toBe('stdin')
    expect(findUnsupportedCopy('-- x\nCOPY t (a, b) FROM\n\tSTDIN WITH (FORMAT csv)')).toBe('stdin')
    expect(findUnsupportedCopy('select 1; copy pg_am from stdin')).toBe('stdin')
    expect(findUnsupportedCopy(`select ';'; /* ; */ copy t from /* c */ stdin`)).toBe('stdin')
  })

  it('finds COPY FROM or TO PROGRAM', () => {
    expect(findUnsupportedCopy(`copy (select 1) to program 'id'`)).toBe('program')
    expect(findUnsupportedCopy(`copy t from program 'cat x'`)).toBe('program')
    expect(findUnsupportedCopy(`select 1;copy t to program $$id$$`)).toBe('program')
  })

  it('leaves other COPY statements and text in literals, comments and identifiers alone', () => {
    expect(findUnsupportedCopy('copy t to stdout')).toBeNull()
    expect(findUnsupportedCopy(`copy t from '/tmp/x.csv'`)).toBeNull()
    expect(findUnsupportedCopy(`select 'copy t from stdin'`)).toBeNull()
    expect(findUnsupportedCopy(`select $$; copy t from stdin$$`)).toBeNull()
    expect(findUnsupportedCopy('select 1 -- ; copy t from stdin')).toBeNull()
    expect(findUnsupportedCopy(`select "; copy t from stdin"`)).toBeNull()
    expect(findUnsupportedCopy(`COPY "x from stdin" TO STDOUT`)).toBeNull()
    expect(findUnsupportedCopy(`copy "t" from stdin`)).toBe('stdin')
    expect(findUnsupportedCopy('select 1 from stdin_table')).toBeNull()
  })

  it('checks only the outer COPY source or destination', () => {
    expect(findUnsupportedCopy('copy (select * from stdin) to stdout')).toBeNull()
    expect(findUnsupportedCopy('copy (select 1 from program) to stdout')).toBeNull()
    expect(findUnsupportedCopy('copy (select 1) to program \'id\'')).toBe('program')
    expect(findUnsupportedCopy('copy t (a, b) from stdin with (format csv)')).toBe('stdin')
    expect(findUnsupportedCopy('copy t from /* c */ stdin')).toBe('stdin')
    // STDIN and STDOUT both mean the client.
    expect(findUnsupportedCopy('copy t from stdout')).toBe('stdin')
    expect(findUnsupportedCopy('copy t to stdin')).toBeNull()
    expect(findUnsupportedCopy('select 1; copy t from program \'id\'')).toBe('program')
  })

  it('finds COPY PROGRAM run from a literal: DO, EXECUTE and function bodies', () => {
    expect(findUnsupportedCopy(`do $$ begin execute 'copy (select 1) to program ''id'''; end $$`)).toBe('program')
    expect(findUnsupportedCopy(`DO $x$ BEGIN EXECUTE 'COPY t FROM /* c */ PROGRAM ''cat''' ; END $x$`)).toBe('program')
    expect(findUnsupportedCopy(`create function f() returns void language plpgsql as $$ begin copy t to program 'id'; end $$`)).toBe('program')
    expect(findUnsupportedCopy(`CREATE OR REPLACE PROCEDURE p() LANGUAGE plpgsql AS $$ BEGIN COPY t TO PROGRAM 'id'; END $$`)).toBe('program')
    expect(findUnsupportedCopy(`select 1; do $$ begin copy t to program 'id'; end $$`)).toBe('program')
    expect(findUnsupportedCopy(`create procedure p() language sql as 'copy t
      to -- c
      program ''id'''`)).toBe('program')
    // Nested literals, and escapes that may spell the target.
    expect(findUnsupportedCopy(`do $a$ begin execute $b$ do $c$ begin execute 'copy t to program ''id'''; end $c$ $b$; end $a$`)).toBe('program')
    expect(findUnsupportedCopy(`do $$ begin execute E'copy t to \\x70rogram ''id'''; end $$`)).toBe('program')
    expect(findUnsupportedCopy(`do $$ begin execute E'copy t to\\nprogram ''id'''; end $$`)).toBe('program')
  })

  it('allows the words copy and program in data', () => {
    expect(findUnsupportedCopy(`insert into t values ('program'), ('to program'), ('copy')`)).toBeNull()
    expect(findUnsupportedCopy(`insert into t values ('copy the file to the server', 'program')`)).toBeNull()
    expect(findUnsupportedCopy(`do $$ begin execute 'copy t to ''/tmp/program.csv'''; end $$`)).toBeNull()
    expect(findUnsupportedCopy(`select 'copy (select program from t) to stdout'`)).toBeNull()
    expect(findUnsupportedCopy(`INSERT INTO notes VALUES ('Please copy the installer to Program Files')`)).toBeNull()
    expect(findUnsupportedCopy(`INSERT INTO notes VALUES ('copy from program output')`)).toBeNull()
    expect(findUnsupportedCopy(`SELECT 'how to copy to program memory'`)).toBeNull()
    expect(findUnsupportedCopy(`INSERT INTO notes VALUES ('Then copy setup.exe to Program Files')`)).toBeNull()
    expect(findUnsupportedCopy(`INSERT INTO notes VALUES ('Step 1; copy files to program dir')`)).toBeNull()
    expect(findUnsupportedCopy(`UPDATE notes SET body = 'begin copy t to program x'`)).toBeNull()
    expect(findUnsupportedCopy(`SELECT E'how to copy\\nto program memory'`)).toBeNull()
  })

  it('decodes U& literals and refuses one with UESCAPE that has a COPY', () => {
    expect(findUnsupportedCopy(`do $$ begin execute U&'copy t to \\0070ROGRAM ''id'''; end $$`)).toBe('program')
    expect(findUnsupportedCopy(`do $$ begin execute U&'copy t to \\+000070ROGRAM ''id'''; end $$`)).toBe('program')
    expect(findUnsupportedCopy(`do $$ begin execute U&'copy t to !0070ROGRAM ''id''' UESCAPE '!'; end $$`)).toBe('program')
    expect(findUnsupportedCopy(`do U&'begin execute ''copy t to \\0070rogram x''; end'`)).toBe('program')
    expect(findUnsupportedCopy(`select U&'d!0061ta' UESCAPE '!'`)).toBeNull()
  })

  it('reads deeply nested literals in linear time', () => {
    const started = performance.now()
    const tags = Array.from({ length: 20_000 }, (_, i) => `$t${i}$`)
    expect(findUnsupportedCopy(`do ${tags.join(' copy ')} to program ${tags.toReversed().join(' ')}`)).toBe('program')
    expect(findUnsupportedCopy(`do ${tags.join(' copy ')} x ${tags.toReversed().join(' ')}`)).toBeNull()
    expect(performance.now() - started).toBeLessThan(1000)
  })

  it('fails closed on SQL it cannot read for sure', () => {
    // standard_conforming_strings off: the quote after `\` does not close.
    expect(findUnsupportedCopy(`select 'a\\'; copy t from stdin; --'`)).toBe('stdin')
    expect(findUnsupportedCopy(`select 'open; copy t to program 'id'`)).toBe('program')
    expect(findUnsupportedCopy(`select 'open`)).toBeNull()
  })

  it('reads unreadable SQL in linear time', () => {
    const started = performance.now()
    expect(findUnsupportedCopy(`select ${'copy '.repeat(100_000)}'unterminated`)).toBeNull()
    expect(findUnsupportedCopy(`select ${'copy '.repeat(100_000)}'unterminated from stdin`)).toBe('stdin')
    expect(performance.now() - started).toBeLessThan(1000)
  })

  it('matches unreadable SQL like the former backtracking pattern', () => {
    const former = /\bcopy\b[\s\S]+\b(?:from\s+std(?:in|out)|(?:from|to)\s+program)\b/i
    const parts = [
      'copy',
      'from',
      'to',
      'stdin',
      'stdout',
      'program',
      ' ',
      '  ',
      '\n',
      'x',
      'copyx',
      '_from',
    ]
    let seed = 7
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed
    }
    for (let run = 0; run < 3000; run++) {
      let sql = `'`
      for (let part = random() % 12; part >= 0; part--)
        sql += parts[random() % parts.length]
      const expected = former.test(sql)
        ? /\b(?:from|to)\s+program\b/i.test(sql)
          ? 'program'
          : /\bfrom\s+std(?:in|out)\b/i.test(sql)
            ? 'stdin'
            : null
        : null
      expect(findUnsupportedCopy(sql), sql).toBe(expected)
    }
  })
})
