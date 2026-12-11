import type { LogLine } from '../../../src/cli/ui/logger.ts'
import type { LogLevel } from '../../../src/config/index.ts'
import { stripVTControlCharacters } from 'node:util'
import { describe, expect, it } from 'vitest'
import { createCliLogger } from '../../../src/cli/ui/logger.ts'

const LINE = /^\d{2}:\d{2}:\d{2}\.\d{3} (debug|info |warn |error) (.*)\n$/

function capture(level: LogLevel, tty = false, noColor = false) {
  const stdout: string[] = []
  const stderr: string[] = []
  const logger = createCliLogger({
    level,
    tty,
    noColor,
    stdout: {
      write: chunk => stdout.push(chunk),
    },
    stderr: {
      write: chunk => stderr.push(chunk),
    },
  })
  return { logger, stdout, stderr }
}

function logAll(logger: ReturnType<typeof createCliLogger>) {
  logger.debug('d')
  logger.info('i %d', 1, { a: 1 })
  logger.warn('w')
  logger.error('e')
}

describe('cli logger', () => {
  it('writes plain timestamped lines with the level as a word', () => {
    const { logger, stdout, stderr } = capture('debug')
    logAll(logger)
    expect(stdout.map(line => LINE.exec(line)?.slice(1))).toEqual([
      ['debug', 'd'],
      ['info ', 'i %d 1 { a: 1 }'],
    ])
    expect(stderr.map(line => LINE.exec(line)?.slice(1))).toEqual([
      ['warn ', 'w'],
      ['error', 'e'],
    ])
    expect([
      ...stdout,
      ...stderr,
    ].join('')).not.toContain('\u001B[')
  })

  it.each([
    ['silent', 0],
    ['error', 1],
    ['warn', 2],
    ['info', 3],
    ['debug', 4],
  ] as const)('honours level %s', (level, count) => {
    const { logger, stdout, stderr } = capture(level)
    logAll(logger)
    expect(stdout.length + stderr.length).toBe(count)
  })

  it('keeps a record on one line while the width getter gives none (plain start output)', () => {
    const stdout: string[] = []
    let columns: number | undefined
    const logger = createCliLogger({
      level: 'info',
      tty: true,
      noColor: true,
      stdout: {
        write: chunk => stdout.push(chunk),
      },
      columns: () => columns,
    })
    const message = 'seed cache at /home/someone/workspace/project/.sidegres/seed/cache'
    logger.info(message)
    expect(stdout.join('').trimEnd().split('\n')).toHaveLength(1)
    columns = 60
    logger.info(message)
    expect(stdout.join('').trimEnd().split('\n').length).toBeGreaterThan(2)
  })

  it('wraps long messages below the message column when the width is known', () => {
    const stdout: string[] = []
    const logger = createCliLogger({
      level: 'info',
      tty: true,
      noColor: true,
      stdout: {
        write: chunk => stdout.push(chunk),
      },
      columns: () => 60,
    })
    logger.info('seed cache at /home/someone/workspace/project/.sidegres/seed/cache')
    expect(stdout.join('').split('\n').slice(1, -1)).toEqual([
      '                   /home/someone/workspace/project/',
      '                   .sidegres/seed/cache',
    ])
    expect(logger.written).toBe(1)
  })

  it('colours on a TTY unless NO_COLOR', () => {
    const tty = capture('info', true)
    tty.logger.info('x')
    expect(tty.stdout[0]).toContain('\u001B[')
    expect(stripVTControlCharacters(tty.stdout[0] ?? '')).toMatch(LINE)

    const noColor = capture('info', true, true)
    noColor.logger.info('x')
    expect(noColor.stdout[0]).not.toContain('\u001B[')
  })

  it('keeps printf placeholders in SQL intact', () => {
    const { logger, stdout } = capture('info')
    logger.info('[#1] SELECT \'%s\' || $1', ['x'])
    expect(LINE.exec(stdout[0] ?? '')?.[2]).toBe('[#1] SELECT \'%s\' || $1 [ \'x\' ]')
  })

  it('does not throttle repeated messages', () => {
    const { logger, stdout } = capture('info')
    for (let index = 0; index < 10; index++) {
      logger.info('same')
    }
    expect(stdout).toHaveLength(10)
  })

  it('keeps recent logs until all views release them', () => {
    const { logger, stdout, stderr } = capture('info')
    const releaseInfo = logger.holdOutput()
    const releaseHelp = logger.holdOutput()
    logger.info('oldest')
    logger.error('an error')
    for (let index = 0; index < 999; index++) {
      logger.warn(`entry ${index}`)
    }
    expect(logger.held).toEqual({ lines: 1001, warnings: 999, errors: 1 })
    // The oldest error goes out of the buffer, but still counts.
    logger.info('pushes the error out')
    expect(logger.held).toEqual({ lines: 1002, warnings: 999, errors: 1 })
    releaseInfo()
    releaseInfo()
    expect(stdout).toEqual([])
    expect(stderr).toEqual([])
    releaseHelp()
    expect(stdout.join('')).toContain('2 earlier log lines omitted')
    expect(stderr).toHaveLength(999)
    expect(stderr[998]).toContain('entry 998')
    expect(logger.held).toEqual({ lines: 0, warnings: 0, errors: 0 })
  })
})

describe('cli logger capture', () => {
  it('tells a watcher of lines written to the terminal only, after the write', () => {
    const { logger, stdout } = capture('info')
    const seen: Array<[string, number]> = []
    const unwatch = logger.watch(line => seen.push([line.plain, stdout.length]))
    logger.info('written')
    const release = logger.holdOutput()
    logger.info('held')
    release()
    const uncapture = logger.capture(() => {})
    logger.info('captured')
    uncapture()
    unwatch()
    logger.info('after')
    expect(seen).toEqual([
      ['written', 1],
    ])
  })

  it('routes lines to the consumer while captured, not counting them as written', () => {
    const { logger, stdout, stderr } = capture('debug')
    const lines: LogLine[] = []
    const release = logger.capture(line => lines.push(line))
    logger.debug('d')
    logger.info('i %d', 1)
    logger.warn('w')
    logger.error('e')
    expect(stdout).toEqual([])
    expect(stderr).toEqual([])
    expect(logger.written).toBe(0)
    expect(lines.map(line => [line.level, line.plain])).toEqual([
      ['debug', 'd'],
      ['info', 'i %d 1'],
      ['warn', 'w'],
      ['error', 'e'],
    ])
    expect(lines.every(line => typeof line.at === 'number')).toBe(true)
    release()
    release()
    logger.info('after')
    expect(lines).toHaveLength(4)
    expect(stdout).toHaveLength(1)
    expect(logger.written).toBe(1)
  })

  it('still writes warnings and errors to a separate (redirected) stderr while captured, also held ones', () => {
    const stdout: string[] = []
    const stderr: string[] = []
    const logger = createCliLogger({
      level: 'info',
      tty: false,
      noColor: true,
      stdout: {
        write: chunk => stdout.push(chunk),
      },
      stderr: {
        write: chunk => stderr.push(chunk),
      },
      stderrSeparate: true,
    })
    const lines: LogLine[] = []
    logger.capture(line => lines.push(line))
    logger.info('i')
    logger.warn('w')
    const release = logger.holdOutput()
    logger.error('e')
    expect(stderr).toHaveLength(1)
    release()
    expect(lines.map(line => line.plain)).toEqual(['i', 'w', 'e'])
    expect(stdout).toEqual([])
    expect(stderr.map(chunk => LINE.exec(chunk)?.slice(1))).toEqual([
      ['warn ', 'w'],
      ['error', 'e'],
    ])
    expect(logger.written).toBe(0)
  })

  it('gives the plain form of coloured text', () => {
    const { logger } = capture('info', true)
    const lines: LogLine[] = []
    logger.capture(line => lines.push(line))
    logger.info('x', { a: 1 })
    expect(lines[0]?.plain).toBe('x { a: 1 }')
  })

  it('does not wrap captured text', () => {
    const lines: LogLine[] = []
    const logger = createCliLogger({
      level: 'info',
      tty: true,
      noColor: true,
      stdout: {
        write: () => {},
      },
      columns: () => 40,
    })
    logger.capture(line => lines.push(line))
    const message = 'seed cache at /home/someone/workspace/project/.sidegres/seed/cache'
    logger.info(message)
    expect(lines[0]?.plain).toBe(message)
  })

  it('the latest capture wins; releasing it restores the previous one', () => {
    const { logger, stdout } = capture('info')
    const first: string[] = []
    const second: string[] = []
    const releaseFirst = logger.capture(line => first.push(line.plain))
    const releaseSecond = logger.capture(line => second.push(line.plain))
    logger.info('a')
    releaseSecond()
    logger.info('b')
    releaseFirst()
    logger.info('c')
    expect(first).toEqual(['b'])
    expect(second).toEqual(['a'])
    expect(stdout).toHaveLength(1)
  })

  it('a hold wins over a capture and flushes to the capture active at release', () => {
    const { logger, stdout, stderr } = capture('info')
    const lines: string[] = []
    const releaseHold = logger.holdOutput()
    logger.info('held')
    logger.warn('held warn')
    expect(logger.held).toEqual({ lines: 2, warnings: 1, errors: 0 })
    const releaseCapture = logger.capture(line => lines.push(line.plain))
    logger.info('still held')
    expect(lines).toEqual([])
    releaseHold()
    expect(lines).toEqual(['held', 'held warn', 'still held'])
    expect(stdout).toEqual([])
    expect(stderr).toEqual([])
    expect(logger.written).toBe(0)
    releaseCapture()
  })

  it('flushes held lines to the terminal when the capture ended before the release', () => {
    const { logger, stdout } = capture('info')
    const lines: string[] = []
    const releaseCapture = logger.capture(line => lines.push(line.plain))
    const releaseHold = logger.holdOutput()
    logger.info('held')
    releaseCapture()
    releaseHold()
    expect(lines).toEqual([])
    expect(stdout).toHaveLength(1)
    expect(logger.written).toBe(1)
  })

  it('sends the omitted notice to the capture', () => {
    const { logger, stdout } = capture('info')
    const lines: string[] = []
    const releaseHold = logger.holdOutput()
    for (let index = 0; index < 1002; index++) {
      logger.info(`entry ${index}`)
    }
    logger.capture(line => lines.push(line.plain))
    releaseHold()
    expect(stdout).toEqual([])
    expect(lines[0]).toBe('2 earlier log lines omitted while a view was open')
    expect(lines).toHaveLength(1001)
    expect(lines.at(-1)).toBe('entry 1001')
  })
})

describe('cli logger recent lines', () => {
  it('keeps printed, held and captured lines in order', () => {
    const { logger } = capture('info')
    logger.info('printed')
    const releaseHold = logger.holdOutput()
    logger.warn('held')
    releaseHold()
    const releaseCapture = logger.capture(() => {})
    logger.error('captured')
    releaseCapture()
    expect(logger.recent().map(line => [line.level, line.plain])).toEqual([
      ['info', 'printed'],
      ['warn', 'held'],
      ['error', 'captured'],
    ])
  })

  it('remembers a line without printing it, only at a logged level', () => {
    const { logger, stdout, stderr } = capture('info')
    logger.remember({ level: 'debug', plain: 'after: hidden', at: 0 })
    logger.remember({ level: 'info', plain: 'after: kept', at: 0 })
    logger.setLevel('debug')
    logger.remember({ level: 'debug', plain: 'after: debug', at: 0 })
    expect(logger.recent().map(line => line.plain)).toEqual(['after: kept', 'after: debug'])
    expect([
      ...stdout,
      ...stderr,
    ]).toEqual([])
  })

  it('caps at the last 1000 lines, oldest first', () => {
    const { logger } = capture('info')
    for (let index = 0; index < 1005; index++) {
      logger.info(`entry ${index}`)
    }
    const recent = logger.recent()
    expect(recent).toHaveLength(1000)
    expect(recent[0]?.plain).toBe('entry 5')
    expect(recent.at(-1)?.plain).toBe('entry 1004')
  })

  it('skips lines below the level and returns a copy', () => {
    const { logger } = capture('info')
    logger.debug('hidden')
    expect(logger.recent()).toEqual([])
    logger.recent().push({
      level: 'info',
      plain: 'x',
      at: 0,
    })
    expect(logger.recent()).toEqual([])
  })
})
