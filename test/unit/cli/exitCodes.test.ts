import { describe, expect, it } from 'vitest'
import { exitCodeFor, formatError, runCommand } from '../../../src/cli/exitCodes.ts'
import { errorResultBlock } from '../../../src/cli/tui/result.ts'
import { EngineDisposalError, SidegresError } from '../../../src/errors.ts'

describe('exit codes', () => {
  it.each([
    ['CONFIG_INVALID', 2],
    ['EXTENSION_UNKNOWN', 2],
    ['HOME_IN_USE', 3],
    ['PG_MAJOR_MISMATCH', 4],
    ['PORT_IN_USE', 5],
    ['PGLITE_START_FAILED', 1],
    ['REGISTRY_UNSAFE', 1],
    ['SOCKET_PATH_TOO_LONG', 1],
    ['CONTROL_TIMEOUT', 1],
    ['STOP_TIMEOUT', 6],
    ['UPGRADE_FAILED', 18],
    ['SEED_NOT_CONFIGURED', 2],
    ['SEED_PARAM_INVALID', 2],
    ['SEED_REQUIREMENT_MISSING', 2],
    ['SEED_NO_REFRESH', 2],
    ['SEED_NO_VERIFY', 2],
    ['SEED_DATA_PRESENT', 2],
    ['SEED_NOT_SEEDED', 8],
    ['SEED_SOURCE_UNAVAILABLE', 19],
    ['SEED_MANIFEST_INVALID', 19],
    ['SEED_CHECKSUM_MISMATCH', 19],
    ['SEED_VERSION_MISMATCH', 19],
    ['SEED_FAILED', 20],
    ['SEED_VERIFY_FAILED', 20],
    ['SEED_SCHEMA_CHANGED', 20],
    ['SEED_HOOK_TIMEOUT', 20],
    ['STARTUP_SETTING_FAILED', 1],
    ['SESSION_RESTORE_FAILED', 1],
    ['SOMETHING_NEW', 1],
  ])('%s exits %d', (code, exit) => {
    expect(exitCodeFor(code)).toBe(exit)
  })
})

describe('error output', () => {
  it('prints the code, indents further lines and adds a fix', () => {
    const error = new SidegresError('CONFIG_INVALID', 'Invalid settings:\n  --port: expected a non-negative integer\nsecond')
    expect(formatError(error)).toEqual({
      exitCode: 2,
      lines: [
        'error CONFIG_INVALID: Invalid settings:',
        '  --port: expected a non-negative integer',
        '  second',
        '  fix the settings above (flag, environment variable or config file key)',
      ],
    })
  })

  it.each([
    ['server', /sidegres stop.*pid 42/],
    ['offline', /sidegres command \(pid 42\).*wait/],
    ['legacy', /predecessor server \(pid 42\)/],
    ['takeover', /remove \/h\/server\.json\.takeover and retry/],
  ])('formats HOME_IN_USE mode %s', (mode, fix) => {
    const error = new SidegresError('HOME_IN_USE', '/h is in use', {
      details: { pid: 42, mode, guard: '/h/server.json.takeover' },
    })
    const { lines, exitCode } = formatError(error)
    expect(exitCode).toBe(3)
    expect(lines[0]).toBe('error HOME_IN_USE: /h is in use')
    expect(lines[1]).toMatch(fix)
  })

  it('shows the last lines of a failed seed after command', () => {
    const output = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join('\n')
    const error = new SidegresError('SEED_FAILED', 'Seed after command exited with code 1: migrate', {
      details: { phase: 'after', afterOutput: `${output}\n\n`, exitCode: 1 },
    })
    const { lines } = formatError(error)
    expect(lines[0]).toBe('error SEED_FAILED: Seed after command exited with code 1: migrate')
    expect(lines.slice(1, 11)).toEqual(Array.from({ length: 10 }, (_, index) => `  | line ${index + 3}`))
  })

  it('hints at seeding only when the data was never seeded, not when it was replaced', () => {
    expect(formatError(new SidegresError('SEED_NOT_SEEDED', 'The database has not been seeded yet')).lines).toEqual([
      'error SEED_NOT_SEEDED: The database has not been seeded yet',
      '  run `sidegres seed` first',
    ])
    expect(formatError(new SidegresError('SEED_NOT_SEEDED', 'Not seeded: the data was replaced outside the seed; run sidegres seed or sidegres seed reset', {
      details: { detached: true },
    })).lines).toEqual([
      'error SEED_NOT_SEEDED: Not seeded: the data was replaced outside the seed; run sidegres seed or sidegres seed reset',
    ])
  })

  it('escapes terminal controls in after output; the error details stay raw', () => {
    const afterOutput = 'ok\n\u001B]0;owned\u0007\rforged'
    const error = new SidegresError('SEED_FAILED', 'Seed after command exited with code 1: migrate', {
      details: { phase: 'after', afterOutput, exitCode: 1 },
    })
    const lines = [
      ...formatError(error).lines,
      ...errorResultBlock(error, 'Seed').details.map(detail => detail.value),
    ]
    expect(lines.some(line => line.includes('\u001B') || line.includes('\r') || line.includes('\u0007'))).toBe(false)
    expect(formatError(error).lines[2]).toBe('  | \\u001b]0;owned\\u0007\\u000dforged')
    expect(error.details).toEqual({ phase: 'after', afterOutput, exitCode: 1 })
  })

  it('says an applied refresh was applied, not that the data is unchanged', () => {
    const applied = new SidegresError('SEED_FAILED', 'The refresh was applied, but the seed state could not be saved: EACCES', {
      details: { phase: 'refresh-state', applied: true },
    })
    const restoredApplied = new SidegresError('SEED_FAILED', '@seed was restored and the follow-up refresh was applied, but the seed state could not be saved', {
      details: { phase: 'refresh-state', restored: true, applied: true },
    })
    for (const error of [applied, restoredApplied]) {
      expect(formatError(error).lines.at(-1)).toBe('  the refresh was applied; its seed state could not be saved')
      expect(errorResultBlock(error, 'Refresh').hint).toBe('the refresh was applied; its seed state could not be saved')
    }
  })

  it('keeps an applied refresh whose state write was denied a seed failure that says so', () => {
    const denied = Object.assign(new Error(`EACCES: permission denied, open '/h/seed/state.json'`), { code: 'EACCES', path: '/h/seed/state.json' })
    const error = new SidegresError('SEED_FAILED', `The refresh was applied, but the seed state could not be saved: ${denied.message}`, {
      cause: denied,
      details: { phase: 'refresh-state', applied: true },
    })
    const formatted = formatError(error)
    expect(formatted.lines[0]).toBe(`error SEED_FAILED: The refresh was applied, but the seed state could not be saved: EACCES: permission denied, open '/h/seed/state.json'`)
    expect(formatted.lines.at(-1)).toBe('  the refresh was applied; its seed state could not be saved')
    expect(formatted.exitCode).toBe(formatError(new SidegresError('SEED_FAILED', 'x')).exitCode)
  })

  it('says a refresh whose result could not be read was applied', () => {
    const error = new SidegresError('SEED_FAILED', 'The refresh was applied, but its result could not be read: count failed', {
      details: { phase: 'refresh-result', applied: true },
    })
    expect(formatError(error).lines.at(-1)).toBe('  the refresh was applied; run `sidegres seed status` to see the seed')
  })

  it('adds no output lines to a SEED_FAILED without after output', () => {
    expect(formatError(new SidegresError('SEED_FAILED', 'Seed apply failed')).lines[0]).toBe('error SEED_FAILED: Seed apply failed')
    expect(formatError(new SidegresError('SEED_FAILED', 'x', {
      details: { phase: 'apply' },
    })).lines.filter(line => line.startsWith('  |'))).toEqual([])
  })

  it('lists the differing columns of SCHEMA_MISMATCH, capped with a count', () => {
    const error = new SidegresError('SCHEMA_MISMATCH', 'The schema differs from the baseline in public.parent', {
      details: {
        tables: ['public.parent'],
        onlyInBaseline: ['public.parent.note:integer:null:'],
        onlyInCurrent: ['public.parent.note:text:not null:\'x\'::text', 'public.parent:pk(id,kind)'],
      },
    })
    expect(formatError(error).lines).toEqual([
      'error SCHEMA_MISMATCH: The schema differs from the baseline in public.parent',
      '  only in baseline: public.parent.note integer',
      '  only in current:  public.parent.note text not null default \'x\'::text',
      '  only in current:  public.parent primary key (id,kind)',
    ])

    const many = new SidegresError('SCHEMA_MISMATCH', 'differs', {
      details: {
        onlyInBaseline: [],
        onlyInCurrent: Array.from({ length: 25 }, (_, index) => `public.t.c${index}:int4:null:`),
      },
    })
    const lines = formatError(many).lines
    expect(lines).toHaveLength(21)
    expect(lines.at(-2)).toBe('  only in current:  public.t.c18 int4')
    expect(lines.at(-1)).toBe('  … 6 more')
  })

  it('says the data is @seed when the refresh after a reset failed', () => {
    const error = new SidegresError('SEED_FAILED', '@seed was restored; the follow-up refresh failed (data is @seed without refresh): x', {
      details: { phase: 'reset-refresh', restored: true },
    })
    const { lines } = formatError(error)
    expect(lines.join('\n')).not.toContain('unchanged')
    expect(lines[1]).toContain('sidegres seed refresh')
    expect(errorResultBlock(error, 'Reset').hint).not.toContain('unchanged')
  })

  it('says the data is @seed when a hook timed out after a reset restored it', () => {
    const { lines } = formatError(new SidegresError('SEED_HOOK_TIMEOUT', 'The seed refresh hook did not finish within 5 s', {
      details: { hook: 'refresh', timeoutMs: 5000, restored: true },
    }))
    expect(lines).toEqual([
      'error SEED_HOOK_TIMEOUT: The seed refresh hook did not finish within 5 s',
      expect.stringContaining('the data is @seed without refresh'),
    ])
  })

  it.each([
    ['SEED_NOT_CONFIGURED', 'sidegres.config.ts'],
    ['SEED_NOT_SEEDED', 'sidegres seed'],
    ['SEED_CHECKSUM_MISMATCH', 'sidegres seed prune'],
    ['SEED_FAILED', 'live data is unchanged'],
    ['SEED_VERIFY_FAILED', 'live data is unchanged'],
    ['SEED_HOOK_TIMEOUT', 'live data is unchanged'],
  ])('adds a fix line for %s', (code, fix) => {
    const { lines } = formatError(new SidegresError(code, 'failed'))
    expect(lines).toEqual([
      `error ${code}: failed`,
      expect.stringContaining(fix),
    ])
  })

  it('formats foreign errors without a code', () => {
    expect(formatError(new Error('boom'))).toEqual({
      lines: ['error: boom'],
      exitCode: 1,
    })
  })

  it('formats a SidegresError of another package copy with its own code', () => {
    const foreign = Object.assign(new Error('acme/app-testdata is not reachable'), { name: 'SidegresError', code: 'SEED_SOURCE_UNAVAILABLE' })
    const { lines, exitCode } = formatError(foreign)
    expect(exitCode).toBe(19)
    expect(lines[0]).toBe('error SEED_SOURCE_UNAVAILABLE: acme/app-testdata is not reachable')
  })

  it('runCommand writes stderr and exits with the mapped code', async () => {
    const written: string[] = []
    const exits: number[] = []
    await runCommand(async () => {
      throw new SidegresError('PORT_IN_USE', 'Cannot listen on 127.0.0.1:5432')
    }, {
      stderr: {
        write: chunk => written.push(chunk),
      },
      exit: code => exits.push(code),
    })
    expect(exits).toEqual([5])
    expect(written.join('')).toMatch(/^error PORT_IN_USE: Cannot listen on 127\.0\.0\.1:5432\n {2}stop the other process/)
  })
})

describe('runCommand after an engine that could not be closed', () => {
  function io() {
    const exits: number[] = []
    const exitedNow: number[] = []
    return {
      exits,
      exitedNow,
      io: {
        stderr: {
          write: () => true,
        },
        exit: (code: number) => exits.push(code),
        exitNow: (code: number) => exitedNow.push(code),
      },
    }
  }

  it('ends the process at once: the engine keeps it alive', async () => {
    const failed = io()
    await runCommand(async () => {
      throw new EngineDisposalError(new Error('PGlite failed to initialize properly'), new Error('No space left on device'))
    }, failed.io)
    expect(failed.exitedNow).toEqual(failed.exits)
    expect(failed.exits).toHaveLength(1)
    const wrapped = io()
    await runCommand(async () => {
      throw new SidegresError('IMPORT_FAILED', 'Could not verify', {
        cause: new EngineDisposalError(new Error('x')),
      })
    }, wrapped.io)
    expect(wrapped.exitedNow).toHaveLength(1)
  })

  it('lets other failures end on their own', async () => {
    const failed = io()
    await runCommand(async () => {
      throw new SidegresError('PORT_IN_USE', 'Cannot listen')
    }, failed.io)
    expect(failed.exits).toEqual([5])
    expect(failed.exitedNow).toEqual([])
  })
})

describe('formatError control characters', () => {
  it('escapes terminal controls in the message but keeps its lines', () => {
    const error = new SidegresError('SEED_VERIFY_FAILED', 'Seed verify failed: 1 of 1 checks failed (\u001B[2Jspoof)\nsecond\u0007 line')
    expect(formatError(error).lines.slice(0, 2)).toEqual([
      'error SEED_VERIFY_FAILED: Seed verify failed: 1 of 1 checks failed (\\u001b[2Jspoof)',
      '  second\\u0007 line',
    ])
  })
})
