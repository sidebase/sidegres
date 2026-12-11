import { describe, expect, it, vi } from 'vitest'
import { FrameBudget } from '../../../src/server/FrameBudget.ts'

describe('frameBudget', () => {
  it('lets everyone read within the limit', () => {
    const budget = new FrameBudget(100)
    expect(budget.update({}, 40)).toBe(true)
    expect(budget.update({}, 60)).toBe(true)
    expect(budget.usedBytes).toBe(100)
  })

  it('over the limit, only the oldest unfinished message goes on; others wait until it frees budget', () => {
    const budget = new FrameBudget(100)
    const a = {}
    const b = {}
    expect(budget.update(a, 80)).toBe(true)
    expect(budget.update(b, 30)).toBe(false)
    // The oldest may grow past the limit: a big message still arrives.
    expect(budget.update(a, 150)).toBe(true)
    const resume = vi.fn()
    budget.wait(b, resume)
    expect(resume).not.toHaveBeenCalled()
    budget.update(a, 0)
    expect(resume).toHaveBeenCalledOnce()
    expect(budget.usedBytes).toBe(30)
  })

  it('the next oldest goes on once the oldest is gone, even still over the limit', () => {
    const budget = new FrameBudget(100)
    const [a, b, c] = [{}, {}, {}]
    budget.update(a, 90)
    budget.update(b, 60)
    budget.update(c, 60)
    const resumeB = vi.fn()
    const resumeC = vi.fn()
    budget.wait(b, resumeB)
    budget.wait(c, resumeC)
    budget.release(a)
    expect(resumeB).toHaveBeenCalledOnce()
    expect(resumeC).not.toHaveBeenCalled()
    budget.update(b, 0)
    expect(resumeC).toHaveBeenCalledOnce()
  })

  it('a holder without an unfinished message may read; release drops its bytes and its wait', () => {
    const budget = new FrameBudget(10)
    const [a, b] = [{}, {}]
    budget.update(a, 50)
    expect(budget.update(b, 0)).toBe(true)
    budget.update(b, 5)
    const resume = vi.fn()
    budget.wait(b, resume)
    budget.release(b)
    budget.release(a)
    expect(resume).not.toHaveBeenCalled()
    expect(budget.usedBytes).toBe(0)
  })

  it('tells the oldest holder over the budget when others start waiting behind it', () => {
    const budget = new FrameBudget(10)
    const [a, b] = [{}, {}]
    const blocking = vi.fn()
    budget.onBlocking(a, blocking)
    budget.update(a, 8)
    expect(budget.isBlocking(a)).toBe(false)
    expect(budget.update(b, 5)).toBe(false)
    budget.wait(b, vi.fn())
    expect(blocking).toHaveBeenCalledOnce()
    expect([
      budget.isBlocking(a),
      budget.isBlocking(b),
    ]).toEqual([true, false])
    budget.update(a, 0)
    expect(budget.isBlocking(a)).toBe(false)
    budget.release(a)
    budget.release(b)
  })
})
