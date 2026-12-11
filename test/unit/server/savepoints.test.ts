import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { commandComplete, errorResponse, readyForQuery, TransactionStatus } from '../../../src/protocol/index.ts'
import { completedStatements, hasSavepointTag, savepointOps, savepointPlan, SavepointStack } from '../../../src/server/savepoints.ts'

describe('savepointOps', () => {
  it('reads savepoint statements with Postgres name folding', () => {
    expect(savepointOps('SAVEPOINT A; release savepoint a; RELEASE "B"; rollback work to savepoint c; ROLLBACK TO d')).toEqual([
      { kind: 'savepoint', name: 'a' },
      { kind: 'release', name: 'a' },
      { kind: 'release', name: 'B' },
      { kind: 'rollback', name: 'c' },
      { kind: 'rollback', name: 'd' },
    ])
  })

  it('marks transaction ends and ignores other statements', () => {
    expect(savepointOps('select 1;; commit; rollback; end; abort; rollback prepared \'x\'; select \'savepoint s\'')).toEqual([
      null,
      { kind: 'end' },
      { kind: 'end' },
      { kind: 'end' },
      { kind: 'end' },
      null,
      null,
    ])
  })

  it('reads names it cannot match as null: U&, over 63 bytes, non-ASCII folding', () => {
    expect(savepointOps(`savepoint U&"\\006E"; rollback to u&"a" uescape '!'; release ${'x'.repeat(64)}; savepoint Ä`)).toEqual([
      { kind: 'savepoint', name: null },
      { kind: 'rollback', name: null },
      { kind: 'release', name: null },
      { kind: 'savepoint', name: 'Ä' },
    ])
  })

  it('gives up on a BEGIN ATOMIC body, which Postgres does not split at its ;', () => {
    expect(savepointOps('CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END; SELECT 2')).toBeNull()
  })
})

describe('savepointPlan', () => {
  it('keeps only the first ops and counts the rest', () => {
    expect(savepointPlan('savepoint a; select 1; release a; end; end', 2)).toEqual({
      ops: [
        { kind: 'savepoint', name: 'a' },
        null,
      ],
      count: 5,
    })
    expect(savepointPlan('begin atomic select 1; end', 1)).toBeNull()
  })
})

describe('hasSavepointTag', () => {
  it('finds a SAVEPOINT, RELEASE or ROLLBACK command tag', () => {
    for (const tag of ['SAVEPOINT', 'RELEASE', 'ROLLBACK']) {
      expect(hasSavepointTag(Buffer.concat([
        commandComplete(tag),
        readyForQuery(TransactionStatus.InTransaction),
      ]))).toBe(true)
    }
    expect(hasSavepointTag(Buffer.concat([
      commandComplete('SELECT 1'),
      readyForQuery(TransactionStatus.InTransaction),
    ]))).toBe(false)
  })
})

describe('completedStatements', () => {
  it('counts statements up to an error', () => {
    const response = Buffer.concat([
      commandComplete('SAVEPOINT'),
      commandComplete('SELECT 1'),
      errorResponse('boom'),
      readyForQuery(TransactionStatus.FailedTransaction),
    ])
    expect(completedStatements(response)).toBe(2)
  })
})

describe('savepointStack', () => {
  it('releases holds taken after the savepoint on rollback and moves them up on release', () => {
    const stack = new SavepointStack<string>()
    stack.took('outer')
    stack.apply({ kind: 'savepoint', name: 'a' })
    stack.took('a1')
    stack.apply({ kind: 'savepoint', name: 'b' })
    stack.took('b1')
    expect(stack.apply({ kind: 'rollback', name: 'b' })).toEqual(['b1'])
    stack.took('b2')
    expect(stack.apply({ kind: 'release', name: 'b' })).toEqual([])
    expect(stack.apply({ kind: 'rollback', name: 'a' })).toEqual(['a1', 'b2'])
    expect(stack.apply({ kind: 'rollback', name: 'unknown' })).toEqual([])
    expect(stack.apply({ kind: 'end' })).toEqual(['outer'])
  })

  it('releases nothing on rollback or release after a name it cannot match, until the transaction ends', () => {
    const stack = new SavepointStack<string>()
    stack.apply({ kind: 'savepoint', name: 'n' })
    stack.took('n1')
    stack.apply({ kind: 'savepoint', name: null })
    stack.took('u1')
    expect(stack.apply({ kind: 'rollback', name: 'n' })).toEqual([])
    expect(stack.apply({ kind: 'release', name: 'n' })).toEqual([])
    expect(stack.apply({ kind: 'end' })).toEqual(['n1', 'u1'])
    stack.apply({ kind: 'savepoint', name: 'n' })
    stack.took('n2')
    expect(stack.apply({ kind: 'rollback', name: 'n' })).toEqual(['n2'])
  })

  it('releases nothing on a rollback to a known name after savepoint statements it did not read', () => {
    const stack = new SavepointStack<string>()
    stack.apply({ kind: 'savepoint', name: 'a' })
    stack.apply({ kind: 'savepoint', name: 'b' })
    stack.took('b1')
    stack.forget()
    expect(stack.apply({ kind: 'rollback', name: 'a' })).toEqual([])
    expect(stack.apply({ kind: 'end' })).toEqual(['b1'])
  })
})
