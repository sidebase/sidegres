import type { ScriptItem, ScriptReaderOptions } from '../../../src/transfer/sql/ScriptReader.ts'
import { readFile } from 'node:fs/promises'
import { join } from 'pathe'
import { describe, expect, it } from 'vitest'
import { SidegresError } from '../../../src/errors.ts'
import { isPlainScript, readScript, ScriptReader } from '../../../src/transfer/sql/ScriptReader.ts'

const fixtureDir = join(import.meta.dirname, '../../fixtures/sql')
const decoder = new TextDecoder()

async function collect(chunks: Iterable<string>, options?: ScriptReaderOptions) {
  const items: ScriptItem[] = []
  for await (const item of readScript(chunks, options)) {
    items.push(item)
  }
  return items
}

async function read(script: string, options?: ScriptReaderOptions) {
  const whole = await collect([script], options)
  const perChar = await collect(script.split(''), options)
  expect(perChar).toEqual(whole)
  return whole
}

function simplify(items: ScriptItem[]) {
  return items.map(item => item.kind === 'copy'
    ? {
        kind: item.kind,
        sql: item.sql,
        data: decoder.decode(item.data),
        line: item.line,
      }
    : item)
}

function scriptError(run: () => unknown) {
  try {
    run()
  }
  catch (error) {
    if (error instanceof SidegresError) {
      return error
    }
    throw error
  }
  throw new Error('expected an error')
}

function readSync(script: string, options?: ScriptReaderOptions) {
  const reader = new ScriptReader(options)
  return [
    ...reader.push(script),
    ...reader.end(),
  ]
}

describe('scriptReader statements', () => {
  it('splits simple statements and records start lines', async () => {
    const items = await read('SELECT 1;\n\n  SELECT 2;SELECT 3\n')
    expect(items).toEqual([
      { kind: 'statement', sql: 'SELECT 1', line: 1 },
      { kind: 'statement', sql: 'SELECT 2', line: 3 },
      { kind: 'statement', sql: 'SELECT 3', line: 3 },
    ])
  })

  it('drops empty statements and leading comments', async () => {
    const items = await read('-- head\n;;\n/* a */ -- b\nSELECT /* in */ 1;\n-- tail\n')
    expect(items).toEqual([
      { kind: 'statement', sql: 'SELECT /* in */ 1', line: 4 },
    ])
  })

  it('keeps semicolons inside a function body with a named dollar tag', async () => {
    const body = 'CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $fn$\nBEGIN\n  PERFORM 1; -- x\n  RETURN $$;$$::text::int;\nEND;\n$fn$'
    const items = await read(`${body};\nSELECT $$a;b$$;`)
    expect(items.map(item => item.sql)).toEqual([body, 'SELECT $$a;b$$'])
  })

  it('does not treat parameters or identifiers with $ as dollar quotes', async () => {
    const items = await read('PREPARE p AS SELECT $1, a$b$c FROM t; SELECT 2;')
    expect(items.map(item => item.sql)).toEqual(['PREPARE p AS SELECT $1, a$b$c FROM t', 'SELECT 2'])
  })

  it('handles doubled quotes in strings and identifiers', async () => {
    const items = await read('SELECT \'it\'\'s;\' AS "a"";b";SELECT 2;')
    expect(items.map(item => item.sql)).toEqual(['SELECT \'it\'\'s;\' AS "a"";b"', 'SELECT 2'])
  })

  it('handles backslash escapes only in E strings', async () => {
    const items = await read('SELECT E\'\\\';\', e\'\\\\\';SELECT \'\\\';SELECT E\'\'\'\';')
    expect(items.map(item => item.sql)).toEqual([
      'SELECT E\'\\\';\', e\'\\\\\'',
      'SELECT \'\\\'',
      'SELECT E\'\'\'\'',
    ])
  })

  it('does not treat an identifier ending in e as an E prefix', async () => {
    const items = await read('SELECT name\'\\\';SELECT 2;')
    expect(items.map(item => item.sql)).toEqual(['SELECT name\'\\\'', 'SELECT 2'])
  })

  it('ignores quotes and semicolons in comments', async () => {
    const items = await read('SELECT 1 -- it\'s; "x\n, 2; /* outer /* inner \' ; */ still ; */ SELECT 3;')
    expect(items.map(item => item.sql)).toEqual([
      'SELECT 1 -- it\'s; "x\n, 2',
      'SELECT 3',
    ])
  })

  it('keeps semicolons inside parentheses', async () => {
    const rule = 'CREATE RULE r AS ON INSERT TO t DO INSTEAD (INSERT INTO a VALUES (1); INSERT INTO b VALUES (\';\'))'
    const items = await read(`${rule};\nSELECT (1);`)
    expect(items.map(item => item.sql)).toEqual([rule, 'SELECT (1)'])
  })

  it('keeps semicolons inside a BEGIN ATOMIC body', async () => {
    const fn = 'CREATE OR REPLACE FUNCTION f(x int) RETURNS int LANGUAGE sql\nBEGIN ATOMIC\n  SELECT 1;\n  SELECT CASE WHEN x > 0 THEN 1 ELSE 2 END;\nEND'
    const proc = 'create procedure p() begin atomic insert into t values (1); end'
    const items = await read(`${fn};\n${proc};\nBEGIN;\nSELECT 1;\nEND;`)
    expect(items.map(item => item.sql)).toEqual([fn, proc, 'BEGIN', 'SELECT 1', 'END'])
  })

  it('ignores BEGIN and CASE inside parentheses of a routine header', async () => {
    const params = 'CREATE FUNCTION f(x int, begin int, "end" int) RETURNS int LANGUAGE sql AS $$SELECT 1$$'
    const table = 'CREATE OR REPLACE FUNCTION g() RETURNS TABLE(begin int, case_ int) LANGUAGE sql AS $$SELECT 1, 2$$'
    const items = await read(`${params};\n${table};\nSELECT 1;\nCREATE FUNCTION h() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END;\nSELECT 2;`)
    expect(items.map(item => item.sql)).toEqual([
      params,
      table,
      'SELECT 1',
      'CREATE FUNCTION h() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END',
      'SELECT 2',
    ])
  })

  it('counts CASE only inside a routine body', async () => {
    const items = await read('CREATE FUNCTION f(x int) RETURNS int LANGUAGE sql STABLE RETURN CASE WHEN x > 0 THEN 1 ELSE 0 END;\nSELECT 3;')
    expect(items.map(item => item.sql)).toEqual([
      'CREATE FUNCTION f(x int) RETURNS int LANGUAGE sql STABLE RETURN CASE WHEN x > 0 THEN 1 ELSE 0 END',
      'SELECT 3',
    ])
  })

  it('strips trailing comments from a statement', async () => {
    const items = await read('SELECT 1 -- c\n;\nSELECT 2 /* d */ ;')
    expect(items.map(item => item.sql)).toEqual(['SELECT 1', 'SELECT 2'])
  })

  it('handles CRLF line ends', async () => {
    const items = await read('SELECT 1;\r\n-- c\r\nSELECT \'a\r\nb\';\r\n')
    expect(items).toEqual([
      { kind: 'statement', sql: 'SELECT 1', line: 1 },
      { kind: 'statement', sql: 'SELECT \'a\r\nb\'', line: 3 },
    ])
  })

  it('emits an unterminated final statement', async () => {
    const items = await read('SELECT 1;\nSELECT \'open')
    expect(items.map(item => item.sql)).toEqual(['SELECT 1', 'SELECT \'open'])
  })
})

describe('scriptReader COPY blocks', () => {
  it('passes data through byte-exact', async () => {
    const data = '1\ta\\tb\\\\c\t\\N\n2\t\\.x\tü€😀\n3\t\\\\.\t\n'
    const items = await read(`COPY public.t (a, "b;", c) FROM stdin;\n${data}\\.\nSELECT 1;\n`)
    expect(simplify(items)).toEqual([
      {
        kind: 'copy',
        sql: 'COPY public.t (a, "b;", c) FROM stdin',
        data,
        line: 1,
      },
      { kind: 'statement', sql: 'SELECT 1', line: 6 },
    ])
    const [first] = items
    expect(first?.kind === 'copy' && first.data).toEqual(new TextEncoder().encode(data))
  })

  it('handles an empty block and CRLF data', async () => {
    const items = await read('COPY t FROM STDIN;\r\n\\.\r\ncopy t (a) from stdin with (format text);\r\n1\r\n2\r\n\\.\r\n')
    expect(simplify(items)).toEqual([
      {
        kind: 'copy',
        sql: 'COPY t FROM STDIN',
        data: '',
        line: 1,
      },
      {
        kind: 'copy',
        sql: 'copy t (a) from stdin with (format text)',
        data: '1\r\n2\r\n',
        line: 3,
      },
    ])
  })

  it('accepts a terminator at the end of input without newline', async () => {
    const items = await read('COPY t FROM stdin;\n1\n\\.')
    expect(simplify(items)).toEqual([
      {
        kind: 'copy',
        sql: 'COPY t FROM stdin',
        data: '1\n',
        line: 1,
      },
    ])
  })

  it('treats FROM stdin inside quotes or other statements as plain SQL', async () => {
    const items = await read('SELECT \'COPY t FROM stdin\';\nCOPY t TO stdout;\nSELECT 2;')
    expect(items.map(item => item.kind)).toEqual(['statement', 'statement', 'statement'])
  })

  it('fails on missing terminator', () => {
    const error = scriptError(() => readSync('SELECT 1;\nCOPY t FROM stdin;\n1\n2\n'))
    expect(error.code).toBe('SCRIPT_UNSUPPORTED')
    expect(error.details).toEqual({ line: 2, command: '.' })
  })
})

describe('scriptReader meta lines', () => {
  it('skips restrict, unrestrict and connect to the current database', async () => {
    const script = '\\restrict abc\nSELECT 1;\n\\connect postgres\n\\c -reuse-previous=on "dbname=\'postgres\'"\nSELECT 2;\n\\unrestrict abc\n'
    const items = await read(script)
    expect(items).toEqual([
      { kind: 'statement', sql: 'SELECT 1', line: 2 },
      { kind: 'statement', sql: 'SELECT 2', line: 5 },
    ])
  })

  it('uses the configured database for connect', async () => {
    const items = await read('\\connect app\nSELECT 1;', { database: 'app' })
    expect(items.map(item => item.sql)).toEqual(['SELECT 1'])
    const error = scriptError(() => readSync('SELECT 1;\n\\connect other\n', { database: 'app' }))
    expect(error.code).toBe('SCRIPT_UNSUPPORTED')
    expect(error.details).toEqual({ line: 2, command: 'connect' })
  })

  it('fails on other backslash commands with the line number', () => {
    const error = scriptError(() => readSync('SELECT 1;\n\n  \\set ON_ERROR_STOP on\n'))
    expect(error.code).toBe('SCRIPT_UNSUPPORTED')
    expect(error.message).toContain('line 3')
    expect(error.details).toEqual({ line: 3, command: 'set' })
  })

  it('fails on a stray terminator', () => {
    const error = scriptError(() => readSync('SELECT 1;\n\\.\n'))
    expect(error.details).toEqual({ line: 2, command: '.' })
  })

  it('does not treat backslash lines inside literals as meta lines', async () => {
    const items = await read('SELECT \'a\n\\set x\';\nSELECT $$\n\\q\n$$;\nSELECT E\'\n\\\\\';')
    expect(items.map(item => item.line)).toEqual([1, 3, 6])
  })
})

describe('isPlainScript', () => {
  it('detects COPY blocks and backslash lines', () => {
    expect(isPlainScript('SET x = 1;\nCREATE TABLE t (a text);\nINSERT INTO t VALUES (\'a\\b\');\n')).toBe(true)
    expect(isPlainScript('SELECT 1;\nCOPY public.t (a) FROM stdin;\n')).toBe(false)
    expect(isPlainScript('\\restrict abc\nSELECT 1;\n')).toBe(false)
    expect(isPlainScript('SELECT 1;\r\n  \\connect x\r\n')).toBe(false)
  })
})

describe('pg_dump 18 fixture', () => {
  it('reads a default-format dump', async () => {
    const script = await readFile(join(fixtureDir, 'pg_dump18-default.sql'), 'utf8')
    expect(isPlainScript(script)).toBe(false)
    const items = simplify(await read(script))
    const copies = items.filter(item => item.kind === 'copy')
    expect(copies.map(item => item.sql)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^COPY public\.users \(.*\) FROM stdin$/),
      expect.stringMatching(/^COPY public\.posts \(.*\) FROM stdin$/),
    ]))
    const posts = copies.find(item => item.sql.startsWith('COPY public.posts'))
    expect(posts?.data).toContain('\\N')
    expect(posts?.data).toContain('\\\\')
    const statements = items.filter(item => item.kind === 'statement').map(item => item.sql)
    expect(statements.some(sql => sql.startsWith('CREATE FUNCTION public.touch_updated_at()') && sql.includes('RETURN NEW;') && sql.endsWith('$$'))).toBe(true)
    const postCount = statements.find(sql => sql.startsWith('CREATE FUNCTION public.post_count('))
    expect(postCount).toMatch(/BEGIN ATOMIC[\s\S]*;\nEND$/)
    const rule = statements.find(sql => sql.startsWith('CREATE RULE tags_audit'))
    expect(rule).toMatch(/'tag; added'::text\);[\s\S]*new\.label\);\n\)$/)
    expect(statements.every(sql => !sql.includes('\\restrict') && !sql.endsWith(';'))).toBe(true)
  })
})
