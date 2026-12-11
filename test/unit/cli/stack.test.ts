import process from 'node:process'
import { describe, expect, it, vi } from 'vitest'
import { configuredStackSizeKb, reexecWithLargerStack, STACK_REEXEC_ENV, stackReexecArgs } from '../../../src/cli/stack.ts'

const base = {
  argv: [
    '/usr/bin/node',
    '/app/dist/cli/main.mjs',
    'start',
    '--memory',
  ],
  execArgv: [],
  env: {},
  platform: 'linux',
  readStackLimitKb: () => 8192,
} as const

describe('cli: stack re-execution', () => {
  it('re-executes the script with its arguments and a larger stack', () => {
    expect(stackReexecArgs(base)).toEqual([
      '--stack-size=4000',
      '/app/dist/cli/main.mjs',
      'start',
      '--memory',
    ])
  })

  it('keeps other Node flags', () => {
    expect(stackReexecArgs({
      ...base,
      execArgv: ['--enable-source-maps'],
    })).toEqual([
      '--enable-source-maps',
      '--stack-size=4000',
      '/app/dist/cli/main.mjs',
      'start',
      '--memory',
    ])
  })

  it('raises a smaller --stack-size', () => {
    expect(stackReexecArgs({
      ...base,
      execArgv: ['--stack-size=500'],
    })?.slice(0, 2)).toEqual(['--stack-size=500', '--stack-size=4000'])
  })

  it.each([
    [
      ['--stack-size=4000'],
    ],
    [
      ['--stack_size=8000'],
    ],
    [
      ['--stack-size', '4000'],
    ],
    [
      ['--stack-size=100', '--stack-size=5000'],
    ],
  ])('does not re-execute when started with %j', (execArgv) => {
    expect(stackReexecArgs({ ...base, execArgv })).toBeNull()
  })

  it('never re-executes twice', () => {
    expect(stackReexecArgs({
      ...base,
      env: { [STACK_REEXEC_ENV]: '1' },
    })).toBeNull()
  })

  it('does not re-execute on Windows', () => {
    expect(stackReexecArgs({ ...base, platform: 'win32' })).toBeNull()
  })

  it('needs room in the native stack', () => {
    expect(stackReexecArgs({
      ...base,
      readStackLimitKb: () => 4096,
    })).toBeNull()
    expect(stackReexecArgs({
      ...base,
      readStackLimitKb: () => undefined,
    })).toBeNull()
    expect(stackReexecArgs({
      ...base,
      readStackLimitKb: () => null,
    })).not.toBeNull()
  })

  it('reads the last --stack-size', () => {
    expect(configuredStackSizeKb([])).toBeNull()
    expect(configuredStackSizeKb(['--stack-size=10', '--stack-size', '20'])).toBe(20)
    expect(configuredStackSizeKb(['--stack-size=abc'])).toBeNull()
  })

  it.each([
    [
      ['--version'],
    ],
    [
      ['-v'],
    ],
    [
      ['start', '--help'],
    ],
    [
      ['seed', '-h'],
    ],
  ])('does not re-execute for output only: %j', (args) => {
    expect(stackReexecArgs({
      ...base,
      argv: ['/usr/bin/node', '/app/main.mjs', ...args],
    })).toBeNull()
  })

  it('re-executes when the output flag follows --', () => {
    expect(stackReexecArgs({
      ...base,
      argv: [
        '/usr/bin/node',
        '/app/main.mjs',
        'start',
        '--',
        '--help',
      ],
    })).not.toBeNull()
  })

  it.each([
    [
      {
        execArgv: ['--inspect'],
      },
    ],
    [
      {
        execArgv: ['--inspect-brk=9229'],
      },
    ],
    [
      {
        execArgv: ['--inspect-wait'],
      },
    ],
    [
      {
        env: { NODE_OPTIONS: '--max-old-space-size=4096 --inspect=0' },
      },
    ],
  ])('does not re-execute under the inspector: %j', (input) => {
    expect(stackReexecArgs({
      ...base,
      ...input,
    })).toBeNull()
  })

  it('treats any SIDEGRES_STACK_REEXEC value as an opt-out', () => {
    expect(stackReexecArgs({
      ...base,
      env: { [STACK_REEXEC_ENV]: '' },
    })).toBeNull()
  })
})

describe('cli: reexecWithLargerStack', () => {
  function deps(execve: ((file: string, args: readonly string[], env: Record<string, string | undefined>) => void) | undefined) {
    return {
      ...base,
      argv: [...base.argv],
      env: { PATH: '/bin' } satisfies Record<string, string | undefined>,
      execPath: '/usr/bin/node',
      execve,
    }
  }

  it('execs the Node binary with the larger stack and the guard set', () => {
    const execve = vi.fn<(file: string, args: readonly string[], env: Record<string, string | undefined>) => void>()
    reexecWithLargerStack(deps(execve))
    expect(execve).toHaveBeenCalledWith('/usr/bin/node', [
      '/usr/bin/node',
      '--stack-size=4000',
      '/app/dist/cli/main.mjs',
      'start',
      '--memory',
    ], { PATH: '/bin', [STACK_REEXEC_ENV]: '1' })
  })

  it('removes the guard of a re-executed process and does not exec again', () => {
    const execve = vi.fn<(file: string, args: readonly string[], env: Record<string, string | undefined>) => void>()
    const input = deps(execve)
    const env: Record<string, string | undefined> = { ...input.env, [STACK_REEXEC_ENV]: '1' }
    reexecWithLargerStack({ ...input, env })
    expect(execve).not.toHaveBeenCalled()
    expect(env).toEqual({ PATH: '/bin' })
  })

  it('returns without execve (older Node)', () => {
    expect(() => reexecWithLargerStack(deps(undefined))).not.toThrow()
  })

  it('keeps running and drops the execve warning when execve throws', async () => {
    const warnings: string[] = []
    function onWarning(warning: Error) {
      warnings.push(warning.message)
    }
    process.on('warning', onWarning)
    try {
      const execve = vi.fn(() => {
        process.emitWarning('process.execve is an experimental feature and might change at any time', 'ExperimentalWarning')
        process.emitWarning('unrelated', 'Warning')
        throw new Error('EACCES')
      })
      expect(() => reexecWithLargerStack(deps(execve))).not.toThrow()
      expect(execve).toHaveBeenCalledOnce()
      await new Promise(resolve => setImmediate(resolve))
      expect(warnings).toEqual(['unrelated'])
    }
    finally {
      process.off('warning', onWarning)
    }
  })
})
