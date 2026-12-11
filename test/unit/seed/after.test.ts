import type { Logger } from '../../../src/logger.ts'
import type { AfterContext } from '../../../src/seed/define.ts'
import { spawnSync } from 'node:child_process'
import { mkdir, realpath, rm } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SidegresError } from '../../../src/errors.ts'
import { silentLogger } from '../../../src/logger.ts'
import { AFTER_OUTPUT_LINE_CHARS, afterCommand, afterLabel, afterOutputTail, runAfter } from '../../../src/seed/after.ts'

const TMP = fileURLToPath(new URL(`../../.tmp/seed-after-${process.pid}`, import.meta.url))
const NODE = process.execPath
const URL_VALUE = 'postgresql://postgres@127.0.0.1:5999/postgres'

let cwd: string

beforeAll(async () => {
  await mkdir(TMP, { recursive: true })
  cwd = await realpath(TMP)
})

afterAll(async () => {
  await rm(TMP, { recursive: true, force: true })
})

function hasSetsid(): boolean {
  return process.platform !== 'win32' && spawnSync('sh', ['-c', 'command -v setsid'], { stdio: 'ignore' }).status === 0
}

function shellNode(script: string): string {
  return `${JSON.stringify(NODE)} -e ${JSON.stringify(script)}`
}

function capture(): { logger: Logger, lines: string[] } {
  const lines: string[] = []
  return {
    lines,
    logger: {
      ...silentLogger,
      debug: message => lines.push(message),
    },
  }
}

function base(signal = new AbortController().signal) {
  return {
    url: URL_VALUE,
    dir: '/seed/dir',
    cwd,
    params: { 'demo.target_date': '2026-06-01' },
    signal,
    logger: silentLogger,
  }
}

async function rejection(promise: Promise<unknown>): Promise<SidegresError> {
  try {
    await promise
  }
  catch (error) {
    if (error instanceof SidegresError)
      return error
    throw error
  }
  throw new Error('expected a rejection')
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  }
  catch {
    return false
  }
}

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline)
      throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

describe('runAfter', () => {
  it('runs a shell string with the seed env, cwd and closed stdin', async () => {
    const { logger, lines } = capture()
    const script = `const e = process.env; console.log([e.SIDEGRES_SEED_URL, e.DATABASE_URL, e.DIRECT_DATABASE_URL, e.SIDEGRES_SEED, process.cwd(), e.PATH ? 'path' : 'nopath'].join('|')); process.stdin.on('data', () => process.exit(3)).on('end', () => console.log('stdin closed'))`
    const durationMs = await runAfter({
      ...base(),
      logger,
      after: shellNode(script),
    })
    expect(durationMs).toBeGreaterThanOrEqual(0)
    expect(lines).toContain(`after: ${[
      URL_VALUE,
      URL_VALUE,
      URL_VALUE,
      '1',
      cwd,
      'path',
    ].join('|')}`)
    expect(lines).toContain('after: stdin closed')
  })

  it('runs an array without shell', async () => {
    const { logger, lines } = capture()
    await runAfter({
      ...base(),
      logger,
      after: [
        NODE,
        '-e',
        'console.log(process.argv[1])',
        '$HOME;no-shell',
      ],
    })
    expect(lines).toEqual(['after: $HOME;no-shell'])
  })

  it('escapes terminal controls in the debug log line', async () => {
    const { logger, lines } = capture()
    await runAfter({
      ...base(),
      logger,
      after: [
        NODE,
        '-e',
        'console.log("\\u001B[2Jx")',
      ],
    })
    expect(lines).toEqual(['after: \\u001b[2Jx'])
  })

  it('passes each non-blank line with its stream to onLine instead of the debug log', async () => {
    const { logger, lines } = capture()
    const received: Array<[string, string]> = []
    await runAfter({
      ...base(),
      logger,
      onLine: (line, stream) => received.push([line, stream]),
      after: [
        NODE,
        '-e',
        'console.log("a\\n\\n  \\nb"); console.error("err"); process.stdout.write("tail")',
      ],
    })
    // stdout and stderr are separate pipes: order only within one stream.
    expect(received.filter(([, stream]) => stream === 'stdout').map(([line]) => line)).toEqual(['a', 'b', 'tail'])
    expect(received.filter(([, stream]) => stream === 'stderr').map(([line]) => line)).toEqual(['err'])
    expect(lines).toEqual([])
  })

  it('keeps running when onLine throws', async () => {
    const { logger, lines } = capture()
    const durationMs = await runAfter({
      ...base(),
      logger,
      onLine: () => {
        throw new Error('render failed')
      },
      after: [
        NODE,
        '-e',
        'console.log("a"); console.log("b")',
      ],
    })
    expect(durationMs).toBeGreaterThanOrEqual(0)
    expect(lines).toEqual([
      'after: line consumer failed:',
      'after: line consumer failed:',
    ])
  })

  it('caps a long output line, with or without a line end', async () => {
    const { logger, lines } = capture()
    await runAfter({
      ...base(),
      logger,
      after: [
        NODE,
        '-e',
        `const c = 'y'.repeat(65536); for (let i = 0; i < 16; i++) process.stdout.write(c); process.stdout.write('\\nshort\\n'); process.stdout.write('z'.repeat(${AFTER_OUTPUT_LINE_CHARS * 3}))`,
      ],
    })
    expect(lines).toEqual([
      `after: ${'y'.repeat(AFTER_OUTPUT_LINE_CHARS)}…`,
      'after: short',
      `after: ${'z'.repeat(AFTER_OUTPUT_LINE_CHARS)}…`,
    ])
  })

  it('calls a function with AfterContext', async () => {
    const calls: AfterContext[] = []
    await runAfter({
      ...base(),
      after: async (ctx) => {
        calls.push(ctx)
      },
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      url: URL_VALUE,
      dir: '/seed/dir',
      params: { 'demo.target_date': '2026-06-01' },
    })
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal)
  })

  it('fails with the output tail and exit code', async () => {
    // exitCode, not exit(): exit() drops output still queued in the child when the reader lags (the socket holds ~200-300
    // small writes). One stream: stdout and stderr have no common order.
    const script = 'for (let i = 0; i < 250; i++) console.log("line " + i); console.log("boom"); process.exitCode = 4'
    const error = await rejection(runAfter({
      ...base(),
      after: shellNode(script),
    }))
    expect(error.code).toBe('SEED_FAILED')
    expect(error.message).toContain('exited with code 4')
    expect(error.details).toMatchObject({ phase: 'after', exitCode: 4 })
    const details = error.details
    const output = typeof details === 'object' && details !== null && 'afterOutput' in details
      ? String(details.afterOutput)
      : ''
    const outputLines = output.split('\n')
    expect(outputLines).toHaveLength(200)
    expect(outputLines.at(-1)).toBe('boom')
    expect(outputLines[0]).toBe('line 51')
  })

  it('keeps the diagnostic when blank lines follow it', async () => {
    const error = await rejection(runAfter({
      ...base(),
      after: shellNode('console.error("boom"); for (let i = 0; i < 250; i++) console.log(""); process.exitCode = 4'),
    }))
    expect(afterOutputTail(error)).toEqual(['boom'])
  })

  it('names only the executable in failures, never its arguments', async () => {
    const array = await rejection(runAfter({
      ...base(),
      after: [
        NODE,
        '-e',
        'process.exit(3)',
        'secret-token',
      ],
    }))
    expect(array.message).toBe(`Seed after command exited with code 3: ${NODE}`)
    const shell = await rejection(runAfter({
      ...base(),
      after: 'TOKEN=secret-token exit 5',
    }))
    expect(shell.message).toBe('Seed after command exited with code 5: exit')
    const missing = await rejection(runAfter({
      ...base(),
      after: ['/nonexistent/sidegres-after-command', 'secret-token'],
    }))
    expect(missing.message).not.toContain('secret-token')
    expect(missing.message).toContain('/nonexistent/sidegres-after-command')
  })

  it('labels after by its executable or as a function', () => {
    expect(afterLabel(['pnpm', 'prisma', 'migrate', 'deploy'])).toBe('pnpm')
    expect(afterLabel('  pnpm   prisma migrate --url=postgres://u:p@h/db')).toBe('pnpm')
    expect(afterLabel('A=1 B=secret pnpm migrate')).toBe('pnpm')
    expect(afterLabel('A=1')).toBe('command')
    expect(afterLabel('ÜPASS=s3cret pnpm x')).toBe('pnpm')
    expect(afterLabel('./bin/x=y/run.sh')).toBe('./bin/x=y/run.sh')
    expect(afterLabel('TOKEN="abc def" pnpm migrate')).toBe('command')
    expect(afterLabel('TOKEN=abc\\ def pnpm migrate')).toBe('command')
    expect(afterLabel('TOKEN=$(get secret-arg) pnpm migrate')).toBe('command')
    expect(afterLabel(async () => {})).toBe('function')
  })

  it('shows only the executable for the TUI, then … when arguments follow', () => {
    expect(afterCommand('  pnpm   prisma migrate deploy')).toBe('pnpm …')
    expect(afterCommand(['pnpm', 'prisma', 'migrate', 'deploy'])).toBe('pnpm …')
    expect(afterCommand('./scripts/after.sh')).toBe('./scripts/after.sh')
    expect(afterCommand(['./scripts/after.sh'])).toBe('./scripts/after.sh')
    expect(afterCommand('deploy hunter')).toBe('deploy …')
    expect(afterCommand('A=1 TOKEN=s3cret pnpm migrate')).toBe('pnpm …')
    expect(afterCommand('A=1 TOKEN=s3cret pnpm')).toBe('pnpm')
    expect(afterCommand('ÜPASS=s3cret pnpm x')).toBe('pnpm …')
    expect(afterCommand('TOKEN="abc def" pnpm migrate')).toBe('command')
    expect(afterCommand('A=1')).toBe('command')
    expect(afterCommand(async () => {})).toBe('function')
  })

  it('never shows a secret in the TUI command', () => {
    const leaks: Array<string | string[]> = [
      'env PGPASSWORD=s3cret pnpm migrate',
      'pnpm migrate --password=s3cret',
      'psql postgres://u:a/b@h/db?x=s3cret',
      'psql postgres://u:s3cret@h/db',
      'psql postgres://u:p@s3cret@h/db',
      'psql postgres://h/db?password=s3cret',
      'tool /p:pass=s3cret',
      'tool +token=s3cret',
      'tool --a:b=s3cret',
      'ÜPASS=s3cret pnpm x',
      'open https://h/cb#access_token=s3cret',
      'psql user:s3cret@host/db',
      'curl -u admin:s3cret https://h',
      'mysql -ps3cret db',
      'tool --key s3cret',
      'curl -H X-Api-Key:s3cret https://h',
      'TOKEN=$(get s3cret) pnpm migrate',
      ['tool', '--password=s3 cret s3cret'],
      ['tool', 'run', '--key', 's3cret'],
      'deploy s3cret',
      'deploy secret',
      'deploy run S3CRETTOKEN',
      'deploy Secret',
      `deploy ${'s'.repeat(25)}s3cret`,
      `deploy ${'secret'.repeat(5)}`,
    ]
    for (const after of leaks) {
      expect(afterCommand(after)).not.toContain('s3cret')
      expect(afterCommand(after)).not.toMatch(/secret/i)
    }
  })

  it('fails when the command cannot start', async () => {
    const error = await rejection(runAfter({
      ...base(),
      after: ['/nonexistent/sidegres-after-command'],
    }))
    expect(error.code).toBe('SEED_FAILED')
    expect(error.details).toMatchObject({ phase: 'after', exitCode: null })
  })

  it('wraps a failing function', async () => {
    const error = await rejection(runAfter({
      ...base(),
      after: async () => {
        throw new Error('migrate failed')
      },
    }))
    expect(error.code).toBe('SEED_FAILED')
    expect(error.message).toBe('Seed after function failed: migrate failed')
    expect(error.details).toMatchObject({ phase: 'after', afterOutput: '', exitCode: null })
    expect(afterOutputTail(error)).toEqual([])
  })

  it('tails the last 10 non-empty output lines, each capped at 500 characters', () => {
    const long = 'x'.repeat(600)
    const output = [
      '',
      ...Array.from({ length: 11 }, (_, index) => `line ${index}`),
      long,
      '  ',
    ].join('\n')
    const error = new SidegresError('SEED_FAILED', 'failed', {
      details: { phase: 'after', afterOutput: output, exitCode: 1 },
    })
    const tail = afterOutputTail(error)
    expect(tail).toHaveLength(10)
    expect(tail[0]).toBe('line 2')
    expect(tail.at(-1)).toBe(`${'x'.repeat(500)}…`)
    expect(afterOutputTail(new SidegresError('SEED_VERIFY_FAILED', 'x', {
      details: { afterOutput: 'y' },
    }))).toEqual([])
  })

  it('kills the process tree on abort', { timeout: 15_000 }, async () => {
    const controller = new AbortController()
    let grandchild = 0
    const { lines } = capture()
    const logger: Logger = {
      ...silentLogger,
      debug: (message) => {
        lines.push(message)
        const match = /^after: pid (\d+)$/.exec(message)
        if (match !== null) {
          grandchild = Number(match[1])
          controller.abort()
        }
      },
    }
    const inner = shellNode('console.log("pid " + process.pid); setTimeout(() => {}, 60000)')
    const error = await rejection(runAfter({
      ...base(controller.signal),
      logger,
      after: `${inner} && echo done`,
    }))
    expect(error.code).toBe('ABORTED')
    expect(grandchild).toBeGreaterThan(0)
    await waitFor(() => !isAlive(grandchild))
  })

  it.skipIf(process.platform === 'win32')('kills grandchildren that ignore SIGTERM after the direct child exited', { timeout: 15_000 }, async () => {
    const controller = new AbortController()
    let grandchild = 0
    const logger: Logger = {
      ...silentLogger,
      debug: (message) => {
        const match = /^after: pid (\d+)$/.exec(message)
        if (match !== null) {
          grandchild = Number(match[1])
          controller.abort()
        }
      },
    }
    const inner = shellNode('process.on("SIGTERM", () => {}); console.log("pid " + process.pid); setInterval(() => {}, 1000)')
    const error = await rejection(runAfter({
      ...base(controller.signal),
      logger,
      after: `${inner} & wait`,
    }))
    try {
      expect(error.code).toBe('ABORTED')
      expect(grandchild).toBeGreaterThan(0)
      await waitFor(() => !isAlive(grandchild))
    }
    finally {
      if (grandchild > 0 && isAlive(grandchild))
        process.kill(grandchild, 'SIGKILL')
    }
  })

  it('throws ABORTED for an already aborted signal', async () => {
    const controller = new AbortController()
    controller.abort()
    expect((await rejection(runAfter({
      ...base(controller.signal),
      after: 'true',
    }))).code).toBe('ABORTED')
  })

  it('times out', { timeout: 15_000 }, async () => {
    const error = await rejection(runAfter({
      ...base(),
      timeoutMs: 2000,
      after: shellNode('console.log("waiting"); setTimeout(() => {}, 60000)'),
    }))
    expect(error.code).toBe('SEED_FAILED')
    expect(error.message).toContain('timed out after 2000 ms')
    expect(error.details).toMatchObject({ phase: 'after', afterOutput: 'waiting' })
  })

  it('times out a function and aborts its signal', { timeout: 15_000 }, async () => {
    let seen: AbortSignal | undefined
    const error = await rejection(runAfter({
      ...base(),
      timeoutMs: 100,
      after: async (ctx) => {
        seen = ctx.signal
        await new Promise(resolve => setTimeout(resolve, 2000))
      },
    }))
    expect(error.code).toBe('SEED_FAILED')
    expect(seen?.aborted).toBe(true)
  })

  it('ticks once a second', { timeout: 15_000 }, async () => {
    const ticks: number[] = []
    await runAfter({
      ...base(),
      onTick: ms => ticks.push(ms),
      after: shellNode('setTimeout(() => {}, 2300)'),
    })
    expect(ticks.length).toBeGreaterThanOrEqual(2)
    expect(ticks[0]).toBeGreaterThanOrEqual(900)
  })

  it('rejects an empty array', async () => {
    const error = await rejection(runAfter({
      ...base(),
      after: [],
    }))
    expect(error.code).toBe('SEED_FAILED')
    expect(error.details).toMatchObject({ phase: 'after' })
  })

  it.runIf(process.platform !== 'win32' && hasSetsid())('does not hang when an escaped grandchild holds the pipes', { timeout: 15_000 }, async () => {
    const { logger, lines } = capture()
    const after = `setsid ${shellNode('console.log("escaped " + process.pid); setTimeout(() => {}, 30000)')} & ${shellNode('setTimeout(() => {}, 30000)')}`
    let escaped = 0
    try {
      const error = await rejection(runAfter({
        ...base(),
        logger,
        timeoutMs: 1000,
        after,
      }))
      expect(error.code).toBe('SEED_FAILED')
      expect(error.message).toContain('timed out')
    }
    finally {
      const match = lines.map(line => /^after: escaped (\d+)$/.exec(line)).find(found => found !== null)
      escaped = Number(match?.[1] ?? 0)
      if (escaped > 0 && isAlive(escaped))
        process.kill(escaped, 'SIGKILL')
    }
    expect(escaped).toBeGreaterThan(0)
  })
})
