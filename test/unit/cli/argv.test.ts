import { describe, expect, it } from 'vitest'
import { collectRepeated, parseSetFlags, validateCommandArgs, wantsVersion, withDefaultCommand } from '../../../src/cli/argv.ts'

const args = {
  'yes': { type: 'boolean', alias: 'y' },
  'port': { type: 'string', alias: 'p' },
  'to': { type: 'string' },
  'sync-commit': { type: 'boolean' },
  'file': { type: 'positional', required: false },
} as const

describe('command arguments', () => {
  it('chooses start only for implicit invocation', () => {
    const commands = new Set(['reset', 'start'])
    expect(withDefaultCommand([], commands)).toEqual(['start'])
    expect(withDefaultCommand(['--memory'], commands)).toEqual(['start', '--memory'])
    expect(withDefaultCommand(['reset', '-y'], commands)).toEqual(['reset', '-y'])
  })

  it('inserts the default sub-command of a group unless a sub-command or help follows', () => {
    const commands = new Set(['seed', 'start'])
    const defaults = {
      seed: {
        name: 'run',
        subCommands: new Set(['run', 'status']),
      },
    }
    expect(withDefaultCommand(['seed'], commands, defaults)).toEqual(['seed', 'run'])
    expect(withDefaultCommand(['seed', '--set', 'a=b'], commands, defaults)).toEqual(['seed', 'run', '--set', 'a=b'])
    expect(withDefaultCommand(['seed', 'status', '--json'], commands, defaults)).toEqual(['seed', 'status', '--json'])
    expect(withDefaultCommand(['seed', 'unknown'], commands, defaults)).toEqual(['seed', 'run', 'unknown'])
    expect(withDefaultCommand(['seed', '--help'], commands, defaults)).toEqual(['seed', '--help'])
    expect(withDefaultCommand(['seed', '-h'], commands, defaults)).toEqual(['seed', '-h'])
    expect(withDefaultCommand(['start', '--memory'], commands, defaults)).toEqual(['start', '--memory'])
  })

  it.each([
    [
      ['--set', '--port', '1'],
    ],
    [
      ['--set', '-y'],
    ],
    [
      ['--to', '-p', '1'],
    ],
  ])('reports a missing value when the next token is a flag %j', (raw) => {
    expect(() => validateCommandArgs(raw, {
      ...args,
      set: { type: 'string' },
    })).toThrow(expect.objectContaining({ code: 'USAGE', message: `Option ${raw[0]} requires a value` }))
  })

  it('accepts dash values that are no flags', () => {
    expect(() => validateCommandArgs(['--to', '-', '--set', '-x=1'], {
      ...args,
      set: { type: 'string' },
    })).not.toThrow()
  })

  it.each(['--help', '-h', '--version', '-v'])('keeps %s at the root when passed alone', (flag) => {
    const commands = new Set(['start'])
    expect(withDefaultCommand([flag], commands)).toEqual([flag])
    expect(withDefaultCommand([flag, '--memory'], commands)).toEqual(['start', flag, '--memory'])
  })

  it('honors the option terminator when looking for version flags', () => {
    expect(wantsVersion(['reset', '-v'])).toBe(true)
    expect(wantsVersion(['import', '--version'])).toBe(true)
    expect(wantsVersion(['import', '--', '--version'])).toBe(false)
    expect(wantsVersion(['import', '--', '-v'])).toBe(false)
  })

  it('accepts bundled short flags, aliases, boolean values, and literal option names', () => {
    expect(() => validateCommandArgs([
      '-yp5941',
      '--no-sync-commit',
      '--',
      '--version',
    ], args)).not.toThrow()
    expect(() => validateCommandArgs(['--syncCommit=false', '--yes=true', '--to=baseline'], args)).not.toThrow()
  })

  it.each([
    [
      ['--paort=5941'],
      'Unknown option --paort',
    ],
    [
      ['-k'],
      'Unknown option -k',
    ],
    [
      ['--to'],
      'Option --to requires a value',
    ],
    [
      ['--to', '--no-sync-commit'],
      'Option --to requires a value',
    ],
    [
      ['--no-to'],
      'Invalid negation --no-to',
    ],
    [
      ['--no-yes=false'],
      'Invalid negation --no-yes',
    ],
    [
      ['--sync-commit=maybe'],
      'Option --sync-commit expects true or false',
    ],
    [
      ['first', 'second'],
      'Unexpected positional argument "second"',
    ],
  ])('refuses invalid command tokens %j', (raw, message) => {
    expect(() => validateCommandArgs(raw, args)).toThrow(expect.objectContaining({ code: 'USAGE', message }))
  })
})

describe('repeatable flags', () => {
  const importArgs = {
    ...args,
    set: { type: 'string' },
  } as const

  it('accepts a repeated --set and keeps a repeated plain flag as before', () => {
    expect(() => validateCommandArgs(['--set', 'demo.a=1', '--set=demo.b=2'], importArgs)).not.toThrow()
    expect(() => validateCommandArgs(['--to', 'a', '--to', 'b'], importArgs)).not.toThrow()
    expect(() => validateCommandArgs(['--set'], importArgs)).toThrow(expect.objectContaining({ code: 'USAGE' }))
  })

  it('collects every value in order and honors the option terminator', () => {
    expect(collectRepeated([
      'file.sql',
      '--set',
      'demo.a=1',
      '--merge',
      '--set=demo.b=x,y',
      '--',
      '--set',
      'ignored',
    ], 'set')).toEqual(['demo.a=1', 'demo.b=x,y'])
    expect(collectRepeated(['file.sql', '--merge'], 'set')).toEqual([])
    expect(() => collectRepeated(['--set', '--merge'], 'set')).toThrow(expect.objectContaining({ code: 'USAGE', message: 'Option --set requires a value' }))
    expect(collectRepeated(['--set=--x=1'], 'set')).toEqual(['--x=1'])
  })

  it('splits key=value at the first =', () => {
    expect(parseSetFlags([
      'demo.a=1',
      'demo.b=x=y',
      'demo.c=',
      'demo.a=2',
    ])).toEqual({
      'demo.a': '2',
      'demo.b': 'x=y',
      'demo.c': '',
    })
  })

  it.each(['demo.a', '=1', ''])('refuses %j', (pair) => {
    expect(() => parseSetFlags([pair])).toThrow(expect.objectContaining({ code: 'USAGE' }))
  })
})
