import { describe, expect, it } from 'vitest'
import { createRecoveryBudget } from '../../src/recoveryBudget.ts'

const limits = { maxPerWindow: 3, windowMs: 60_000, maxTotal: 5 }

describe('recovery budget', () => {
  it('allows 3 real exits a minute, then shuts down', () => {
    const budget = createRecoveryBudget(limits)
    expect([0, 1, 2, 3].map(second => budget.take('exit', second * 1000))).toEqual(['reopen', 'reopen', 'reopen', 'window'])
    expect(budget.total).toBe(3)
  })

  it('allows real exits again once the window passed', () => {
    const budget = createRecoveryBudget(limits)
    for (const now of [0, 1, 2]) {
      budget.take('exit', now)
    }
    expect(budget.take('exit', 60_001)).toBe('reopen')
  })

  it('does not count lost answers against the window', () => {
    const budget = createRecoveryBudget(limits)
    expect([0, 1, 2, 3, 4].map(now => budget.take('lostAnswer', now))).toEqual([
      'reopen',
      'reopen',
      'reopen',
      'reopen',
      'reopen',
    ])
  })

  it('leaves the window to real exits after lost answers', () => {
    const budget = createRecoveryBudget({ ...limits, maxTotal: 10 })
    for (const now of [0, 1, 2, 3]) {
      budget.take('lostAnswer', now)
    }
    expect([4, 5, 6, 7].map(now => budget.take('exit', now))).toEqual(['reopen', 'reopen', 'reopen', 'window'])
  })

  it('stops at the total of either kind', () => {
    const budget = createRecoveryBudget(limits)
    for (const now of [0, 1, 2, 3, 4]) {
      budget.take(now % 2 === 0
        ? 'lostAnswer'
        : 'exit', now * 30_000)
    }
    expect(budget.take('lostAnswer', 200_000)).toBe('total')
    expect(budget.take('exit', 400_000)).toBe('total')
    expect(budget.total).toBe(5)
  })
})
