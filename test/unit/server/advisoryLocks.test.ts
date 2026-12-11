import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { advisoryKey, advisoryKeysQuery, AdvisoryLocks, parameterTypes, parseAdvisoryCalls, parseAdvisoryExpressionCall, readBind, readInteger, resultFormats, resultRows, rowDescription } from '../../../src/server/advisoryLocks.ts'

describe('parseAdvisoryCalls with one call', () => {
  it('reads NULL keys', () => {
    expect(parseAdvisoryCalls('select pg_advisory_lock(NULL)')?.[0]?.args).toEqual([
      { value: null },
    ])
    expect(parseAdvisoryCalls('select pg_advisory_lock(-null)')).toBeNull()
  })

  it('leaves a constant out of its cast\'s range to the engine', () => {
    expect(parseAdvisoryCalls('select pg_advisory_lock(5000000000::int)')).toBeNull()
    expect(parseAdvisoryCalls('select pg_advisory_lock(-2147483648::int4)')).toBeNull()
    expect(parseAdvisoryCalls('select pg_advisory_lock(2147483647::int, 1)')?.[0]?.args).toEqual([
      { value: 2147483647n },
      { value: 1n },
    ])
    expect(parseAdvisoryCalls('select pg_advisory_lock(5000000000::bigint)')?.[0]?.args).toEqual([
      { value: 5000000000n },
    ])
  })

  it('truncates the alias to 63 bytes like Postgres', () => {
    expect(parseAdvisoryCalls(`select pg_advisory_lock(1) as ${'a'.repeat(70)}`)?.[0]?.column).toBe('a'.repeat(63))
    expect(parseAdvisoryExpressionCall(`select pg_advisory_lock(1 + 1) as "${'ü'.repeat(40)}"`)?.column).toBe('ü'.repeat(31))
  })

  it('leaves keys of more than 20 digits to the engine, without converting them', () => {
    expect(parseAdvisoryCalls(`select pg_advisory_lock(${'0'.repeat(30)}42)`)?.[0]?.args).toEqual([
      { value: 42n },
    ])
    expect(parseAdvisoryCalls(`select pg_advisory_lock(${'9'.repeat(21)})`)).toBeNull()
    expect(parseAdvisoryCalls(`select pg_advisory_lock(${'7'.repeat(3_000_000)})`)).toBeNull()
  })

  it('reads plain advisory calls with constants or parameters', () => {
    expect(parseAdvisoryCalls('SELECT pg_advisory_lock(72707369)')?.[0]).toEqual({
      fn: expect.objectContaining({
        name: 'pg_advisory_lock',
        operation: 'lock',
        level: 'session',
        mode: 'exclusive',
      }),
      args: [
        { value: 72707369n },
      ],
      column: 'pg_advisory_lock',
    })
    expect(parseAdvisoryCalls('select pg_try_advisory_lock(42) as got;')?.[0]).toMatchObject({
      column: 'got',
      args: [
        { value: 42n },
      ],
    })
    expect(parseAdvisoryCalls('SELECT pg_catalog.pg_advisory_unlock_shared(-1, 2) "Done"')?.[0]).toMatchObject({
      fn: { operation: 'unlock', mode: 'shared' },
      args: [
        { value: -1n },
        { value: 2n },
      ],
      column: 'Done',
    })
    expect(parseAdvisoryCalls('SELECT pg_try_advisory_xact_lock($1::bigint)')?.[0]).toMatchObject({
      fn: { operation: 'try', level: 'xact' },
      args: [
        { parameter: 1 },
      ],
    })
    expect(parseAdvisoryCalls('/* migrate */ SELECT pg_advisory_unlock_all()')?.[0]).toMatchObject({
      fn: { operation: 'unlock_all' },
      args: [],
    })
  })

  it('leaves everything else to Postgres', () => {
    // Parameter numbers Postgres rejects: never expanded into a parameter description.
    expect(parseAdvisoryCalls('select pg_advisory_lock($0)')).toBeNull()
    expect(parseAdvisoryCalls('select pg_advisory_lock($65536)')).toBeNull()
    expect(parseAdvisoryCalls('select pg_advisory_lock($999999999999)')).toBeNull()
    for (const sql of [
      'SELECT pg_advisory_lock(hashtext(\'x\'))',
      'SELECT pg_advisory_lock(1), 2',
      'SELECT pg_advisory_lock(1) FROM t',
      'SELECT pg_advisory_lock(1); SELECT 1',
      'SELECT pg_advisory_lock(\'1\')',
      'SELECT pg_advisory_lock(1, 2, 3)',
      'SELECT pg_advisory_unlock_all(1)',
      'SELECT pg_advisory_lock()',
      'SELECT * FROM pg_locks',
      'SELECT pg_advisory_lock(1.5)',
    ])
      expect(parseAdvisoryCalls(sql), sql).toBeNull()
  })
})

describe('parseAdvisoryCalls', () => {
  it('reads several calls in order, each with its alias or function name', () => {
    expect(parseAdvisoryCalls('SELECT pg_try_advisory_xact_lock_shared(77) AS shared, pg_try_advisory_xact_lock(77) AS excl')?.map(call => [call.fn.name, call.column])).toEqual([
      ['pg_try_advisory_xact_lock_shared', 'shared'],
      ['pg_try_advisory_xact_lock', 'excl'],
    ])
    expect(parseAdvisoryCalls('select pg_advisory_lock(1), pg_catalog.pg_try_advisory_lock(2, 3) "X", pg_advisory_unlock_all();')?.map(call => call.column)).toEqual([
      'pg_advisory_lock',
      'X',
      'pg_advisory_unlock_all',
    ])
    expect(parseAdvisoryCalls('select pg_advisory_lock(1), pg_advisory_lock(2)')).toHaveLength(2)
    expect(parseAdvisoryCalls('select pg_advisory_lock(1) as from')?.[0]?.column).toBe('from')
    expect(parseAdvisoryCalls('select pg_advisory_lock(1) from')).toBeNull()
  })

  it('types parameters by the calls that use them, and leaves conflicting ones to the engine', () => {
    expect(parameterTypes(parseAdvisoryCalls('select pg_advisory_lock($1), pg_advisory_unlock($2)') ?? expect.fail())).toEqual([20, 20])
    expect(parameterTypes(parseAdvisoryCalls('select pg_advisory_lock($2), pg_advisory_lock($1, $3)') ?? expect.fail())).toEqual([23, 20, 23])
    expect(parseAdvisoryCalls('select pg_advisory_lock($1), pg_advisory_lock($1, 2)')).toBeNull()
    expect(parseAdvisoryCalls('select pg_advisory_lock($3), pg_advisory_lock(1, $1)')).toBeNull()
  })

  it.each([
    'select pg_advisory_lock(1), 2',
    'select pg_advisory_lock(1), pg_advisory_lock(2) from t',
    'select pg_advisory_lock(1),',
    'select pg_advisory_lock(1) pg_advisory_lock(2)',
    'select pg_advisory_lock(1), now()',
    `select ${Array.from({ length: 17 }, (_, index) => `pg_try_advisory_lock(${index})`).join(', ')}`,
  ])('leaves %s to the engine', (sql) => {
    expect(parseAdvisoryCalls(sql)).toBeNull()
  })

  it('describes and answers one row with a column per call', () => {
    const calls = parseAdvisoryCalls('select pg_advisory_lock(1) a, pg_try_advisory_lock(2) b, pg_try_advisory_lock(null) c') ?? expect.fail()
    const description = rowDescription(calls, [])
    expect(description.readInt16BE(5)).toBe(3)
    expect(description.toString('latin1')).toMatch(/a\0[\s\S]*b\0[\s\S]*c\0/)
    const rows = resultRows(calls, [true, false, null], [])
    // DataRow: 3 columns, void '', 'f', NULL.
    expect(rows.subarray(0, 1).toString()).toBe('D')
    expect(rows.readInt16BE(5)).toBe(3)
    expect([
      ...rows.subarray(7, 7 + 4 + 4 + 1 + 4),
    ]).toEqual([
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      1,
      0x66,
      255,
      255,
      255,
      255,
    ])
  })
})

describe('parseAdvisoryExpressionCall', () => {
  it('takes key expressions as written, with the alias as the column', () => {
    expect(parseAdvisoryExpressionCall(`SELECT pg_catalog.pg_advisory_lock(hashtext('a,b)'));`)).toMatchObject({
      fn: { name: 'pg_advisory_lock' },
      args: [`hashtext('a,b)')`],
      column: 'pg_advisory_lock',
    })
    expect(parseAdvisoryExpressionCall('select pg_try_advisory_xact_lock(abs(-1 * 2), 3::int4 % 2) as "Got"')).toMatchObject({
      args: ['abs(-1 * 2)', '3::int4 % 2'],
      column: 'Got',
    })
  })

  it('takes the hash keys of migration and job tools', () => {
    for (const key of [
      `('x' || md5('job'))::bit(64)::bigint`,
      `('x' || encode(pg_catalog.sha256('job'::bytea), 'hex'))::bit(64)::bigint`,
      `hashtextextended(current_database() || 'x', 0)`,
      `x'1f'::bit(8)::int`,
      `u&'k' || E'\\x'`,
      `null`,
    ])
      expect(parseAdvisoryExpressionCall(`select pg_advisory_lock(${key})`), key).not.toBeNull()
  })

  it('leaves keys that read data or have effects to the engine', () => {
    for (const key of [
      'v',
      '"v"',
      't.v',
      '(select 3)',
      'generate_series(1, 3)',
      `length(set_config('log_statement', 'all', false))`,
      `nextval('s')`,
      'f(1)',
      'hashtext',
      `1::regclass::int`,
      `'1'::pg_catalog.int8`,
    ])
      expect(parseAdvisoryExpressionCall(`select pg_advisory_lock(${key})`), key).toBeNull()
  })

  it('leaves other SQL and keys with parameters to the engine', () => {
    expect(parseAdvisoryExpressionCall('select pg_advisory_lock(hashtext($1))')).toBeNull()
    expect(parseAdvisoryExpressionCall('select pg_advisory_lock(1) from t')).toBeNull()
    expect(parseAdvisoryExpressionCall('select pg_advisory_lock(1); select 2')).toBeNull()
    expect(parseAdvisoryExpressionCall('select pg_advisory_lock(1, 2, 3)')).toBeNull()
    expect(parseAdvisoryExpressionCall('select pg_advisory_lock()')).toBeNull()
    expect(parseAdvisoryExpressionCall('select pg_advisory_unlock_all()')).toBeNull()
    expect(parseAdvisoryExpressionCall(`select pg_advisory_lock(hashtext('x)`)).toBeNull()
  })

  it('evaluates keys with the types Postgres passes', () => {
    expect(advisoryKeysQuery({
      fn: {
        name: 'pg_advisory_lock',
        operation: 'lock',
        level: 'session',
        mode: 'exclusive',
      },
      args: ['a'],
      column: 'x',
    }))
      .toBe('SELECT pg_catalog.int8pl((a), 0)::text')
    expect(advisoryKeysQuery({
      fn: {
        name: 'pg_advisory_lock',
        operation: 'lock',
        level: 'session',
        mode: 'exclusive',
      },
      args: ['a', 'b'],
      column: 'x',
    }))
      .toBe('SELECT pg_catalog.int4pl((a), 0)::text, pg_catalog.int4pl((b), 0)::text')
  })
})

describe('advisory keys and parameters', () => {
  it('reads integer text of any length without converting more than 20 digits', () => {
    expect(readInteger(Buffer.from(` -${'0'.repeat(1000)}42 `), 0)).toBe(-42n)
    expect(readInteger(Buffer.from('+000'), 0)).toBe(0n)
    // Not converted: one value past int8 stands for it.
    const huge = readInteger(Buffer.from('9'.repeat(3_000_000)), 0)
    expect(huge).toBe(2n ** 64n)
    expect(advisoryKey([huge ?? 0n])).toBeNull()
    expect(readInteger(Buffer.from('12a'), 0)).toBeNull()
  })

  it('separates one bigint key from two integer keys and rejects out of range', () => {
    expect(advisoryKey([1n])).not.toBe(advisoryKey([0n, 1n]))
    expect(advisoryKey([2n ** 63n])).toBeNull()
    expect(advisoryKey([2n ** 31n, 1n])).toBeNull()
    expect(parameterTypes(parseAdvisoryCalls('select pg_advisory_lock($1)') ?? expect.fail())).toEqual([20])
    expect(parameterTypes(parseAdvisoryCalls('select pg_advisory_lock($1, $2)') ?? expect.fail())).toEqual([23, 23])
  })

  it('reads Bind values in text and binary', () => {
    const int16 = (value: number) => Buffer.from([value >> 8, value & 255])
    const int32 = (value: number) => {
      const buf = Buffer.alloc(4)
      buf.writeInt32BE(value)
      return buf
    }
    const binary = Buffer.alloc(8)
    binary.writeBigInt64BE(-5n)
    const rest = Buffer.concat([
      int16(2),
      int16(0),
      int16(1),
      int16(2),
      int32(2),
      Buffer.from('42'),
      int32(8),
      binary,
      int16(1),
      int16(1),
    ])
    const bind = readBind(rest)
    expect(bind?.resultFormats).toEqual([1])
    expect(bind?.values.map((value, index) => value && readInteger(value, bind.formats[index] ?? 0))).toEqual([42n, -5n])
    expect(readBind(Buffer.from([0, 1]))).toBeNull()
  })
})

describe('advisoryLocks', () => {
  const a = { name: 'a' }
  const b = { name: 'b' }

  it('has room for a bounded number of held keys, and always for a key the owner holds', () => {
    const locks = new AdvisoryLocks({ maxEntries: 2 })
    expect(locks.tryAcquire('8:1', a, 'exclusive', 'session')).toBe(true)
    expect(locks.tryAcquire('8:2', b, 'shared', 'xact')).toBe(true)
    expect(locks.hasRoom('8:3', a)).toBe(false)
    expect(locks.hasRoom('8:1', a)).toBe(true)
    expect(locks.hasRoom('8:2', a)).toBe(false)
    locks.releaseAll(b, 'xact')
    expect(locks.hasRoom('8:3', a)).toBe(true)
    expect(locks.release('8:1', a, 'exclusive')).toBe(true)
    expect(locks.tryAcquire('8:3', a, 'exclusive', 'session')).toBe(true)
    expect(locks.tryAcquire('8:4', a, 'exclusive', 'session')).toBe(true)
    expect(locks.hasRoom('8:5', b)).toBe(false)
  })

  it('is re-entrant per owner and exclusive between owners', () => {
    const locks = new AdvisoryLocks()
    expect(locks.tryAcquire('8:1', a, 'exclusive', 'session')).toBe(true)
    expect(locks.tryAcquire('8:1', a, 'exclusive', 'session')).toBe(true)
    expect(locks.tryAcquire('8:1', b, 'exclusive', 'session')).toBe(false)
    expect(locks.tryAcquire('8:1', b, 'shared', 'session')).toBe(false)
    expect(locks.release('8:1', a, 'exclusive')).toBe(true)
    expect(locks.tryAcquire('8:1', b, 'exclusive', 'session')).toBe(false)
    expect(locks.release('8:1', a, 'exclusive')).toBe(true)
    expect(locks.release('8:1', a, 'exclusive')).toBe(false)
    expect(locks.tryAcquire('8:1', b, 'exclusive', 'session')).toBe(true)
  })

  it('shares shared locks and releases only the caller\'s locks', () => {
    const locks = new AdvisoryLocks()
    expect(locks.tryAcquire('8:1', a, 'shared', 'session')).toBe(true)
    expect(locks.tryAcquire('8:1', b, 'shared', 'session')).toBe(true)
    expect(locks.tryAcquire('8:2', a, 'exclusive', 'session')).toBe(true)
    locks.releaseAll(b)
    expect(locks.heldBy(a)).toBe(2)
    expect(locks.heldBy(b)).toBe(0)
  })

  it('wakes a waiter on release and aborts a wait', async () => {
    const locks = new AdvisoryLocks()
    locks.tryAcquire('8:1', a, 'exclusive', 'session')
    const waiting = locks.acquire('8:1', b, 'exclusive', 'session', new AbortController().signal)
    locks.releaseAll(a)
    await waiting
    expect(locks.heldBy(b)).toBe(1)
    const abort = new AbortController()
    const aborted = locks.acquire('8:1', a, 'exclusive', 'session', abort.signal)
    abort.abort()
    await expect(aborted).rejects.toMatchObject({ code: 'ABORTED' })
    locks.releaseAll(b)
    expect(locks.heldBy(a)).toBe(0)
  })

  it('queues a new shared lock behind a waiting exclusive one', async () => {
    const c = { name: 'c' }
    const locks = new AdvisoryLocks()
    locks.tryAcquire('1:1', a, 'shared', 'session')
    const exclusive = locks.acquire('1:1', b, 'exclusive', 'session', new AbortController().signal)
    expect(locks.tryAcquire('1:1', c, 'shared', 'session')).toBe(false)
    // Re-entry of a mode already held is not held back.
    expect(locks.tryAcquire('1:1', a, 'shared', 'session')).toBe(true)
    const shared = locks.acquire('1:1', c, 'shared', 'session', new AbortController().signal)
    locks.releaseAll(a)
    await exclusive
    expect([
      locks.heldBy(b),
      locks.heldBy(c),
    ]).toEqual([1, 0])
    locks.releaseAll(b)
    await shared
    expect(locks.heldBy(c)).toBe(1)
  })

  it('wakes waiters held back only by an aborted one', async () => {
    const c = { name: 'c' }
    const locks = new AdvisoryLocks()
    locks.tryAcquire('2:1', a, 'shared', 'session')
    const abort = new AbortController()
    const exclusive = locks.acquire('2:1', b, 'exclusive', 'session', abort.signal)
    const shared = locks.acquire('2:1', c, 'shared', 'session', new AbortController().signal)
    abort.abort()
    await expect(exclusive).rejects.toMatchObject({ code: 'ABORTED' })
    await shared
    expect(locks.heldBy(c)).toBe(1)
  })

  it('lets a holder upgrade ahead of waiters, like Postgres', async () => {
    const locks = new AdvisoryLocks()
    locks.tryAcquire('3:1', a, 'shared', 'session')
    const waiting = locks.acquire('3:1', b, 'exclusive', 'session', new AbortController().signal)
    // b waits for a's shared hold: queuing a behind b would wait forever.
    expect(locks.tryAcquire('3:1', a, 'exclusive', 'session')).toBe(true)
    expect(locks.wouldDeadlock('3:1', a, 'exclusive')).toBe(false)
    locks.releaseAll(a)
    await waiting
    expect(locks.heldBy(b)).toBe(1)
  })

  it('detects a cycle of advisory waits', () => {
    const c = { name: 'c' }
    const locks = new AdvisoryLocks()
    const never = new AbortController().signal
    locks.tryAcquire('k1', a, 'exclusive', 'session')
    locks.tryAcquire('k2', b, 'exclusive', 'session')
    locks.tryAcquire('k3', c, 'exclusive', 'session')
    void locks.acquire('k2', a, 'exclusive', 'session', never)
    expect(locks.wouldDeadlock('k1', b, 'exclusive')).toBe(true)
    // A longer chain: b waits for k3, c asks for k1.
    void locks.acquire('k3', b, 'exclusive', 'session', never)
    expect(locks.wouldDeadlock('k1', c, 'exclusive')).toBe(true)
    expect(locks.wouldDeadlock('k1', { name: 'd' }, 'exclusive')).toBe(false)
  })

  it('releases transaction-level locks on their own', () => {
    const locks = new AdvisoryLocks()
    locks.tryAcquire('8:1', a, 'exclusive', 'xact')
    locks.tryAcquire('8:2', a, 'exclusive', 'session')
    locks.releaseAll(a, 'xact')
    expect(locks.tryAcquire('8:1', b, 'exclusive', 'session')).toBe(true)
    expect(locks.tryAcquire('8:2', b, 'exclusive', 'session')).toBe(false)
  })
})

describe('resultFormats', () => {
  it('expands none, one or one per column', () => {
    expect(resultFormats([], 2)).toEqual([false, false])
    expect(resultFormats([1], 2)).toEqual([true, true])
    expect(resultFormats([0, 1], 2)).toEqual([false, true])
  })

  it('fails like Postgres for a wrong count or an unknown code', () => {
    expect(resultFormats([0, 1, 0], 2)).toEqual({ text: 'bind message has 3 result formats but query has 2 columns', code: '08P01' })
    expect(resultFormats([2], 1)).toEqual({ text: 'unsupported format code: 2', code: '22023' })
  })
})
