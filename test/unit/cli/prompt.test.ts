import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { ask, isYes } from '../../../src/cli/ui/prompt.ts'

describe('prompt', () => {
  it('writes the question to the given sink and returns the trimmed line', async () => {
    const input = new PassThrough()
    const written: string[] = []
    const answer = ask('Continue? [y/N] ', {
      input,
      output: {
        write: chunk => written.push(chunk),
      },
    })
    input.write('  yes \n')
    expect(await answer).toBe('yes')
    expect(written).toEqual(['Continue? [y/N] '])
    expect(isYes('yes')).toBe(true)
    expect(isYes('Y')).toBe(true)
    expect(isYes('no')).toBe(false)
    expect(isYes('')).toBe(false)
  })

  it('answers an empty line at end of input (Ctrl+D), also when the input already ended', async () => {
    const input = new PassThrough()
    const output = {
      write: () => true,
    }
    const answer = ask('Continue? [y/N] ', { input, output })
    input.end()
    expect(await answer).toBe('')
    expect(await ask('Again? [y/N] ', { input, output })).toBe('')
    expect(isYes('')).toBe(false)
  })
})
