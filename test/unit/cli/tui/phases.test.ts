import { Writable } from 'node:stream'
import { stripVTControlCharacters } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPhaseView, terminalReflows } from '../../../../src/cli/tui/phases.ts'
import { screen } from '../../../helpers/fakeTty.ts'
import { Terminal } from '../../../helpers/terminal.ts'

class TtyOutput extends Writable {
  readonly isTTY = true
  columns = 80
  rows = 24
  chunks: string[] = []

  override _write(chunk: unknown, _encoding: BufferEncoding, callback: () => void) {
    this.chunks.push(String(chunk))
    callback()
  }

  get text() {
    return this.chunks.join('')
  }

  get plain() {
    return stripVTControlCharacters(this.text)
  }

  get screen() {
    return screen(this.text)
  }
}

let time = 0

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubEnv('CI', '')
  time = 0
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

function setup(options: { columns?: number, signal?: AbortSignal, reflows?: boolean } = {}) {
  const output = new TtyOutput()
  if (options.columns !== undefined)
    output.columns = options.columns
  const stdout = vi.spyOn(process.stdout, 'write')
  const view = createPhaseView(output, {
    unicode: true,
    now: () => time,
    reflows: options.reflows ?? true,
    ...(options.signal === undefined
      ? {}
      : { signal: options.signal }),
  })
  return { output, view, stdout }
}

describe('phase view (contract H)', () => {
  it('after a resize the old log keeps a ◇ head and the log redraws below a │, never taller than the screen', () => {
    const { output, view } = setup()
    output.rows = 8
    view.progress('after', 0, undefined, 'pnpm x')
    for (let index = 0; index < 3; index++)
      view.afterLine(`line ${index}`)
    output.emit('resize')
    view.afterLine('line 3')
    // Nothing is drawn until the size settles.
    expect(output.screen).not.toContain('line 3')
    vi.advanceTimersByTime(200)
    expect(output.screen).toBe('◇  after: pnpm x\n│  line 0\n│  line 1\n│  line 2\n│\n◆  after: pnpm x\n│  line 0\n│  line 1\n│  line 2\n│  line 3')
    for (let index = 4; index < 10; index++)
      view.afterLine(`line ${index}`)
    const block = output.screen.split('│\n◆').at(-1) ?? ''
    expect(block.split('\n')).toHaveLength(output.rows - 1)
    expect(block).toContain('… 5 earlier lines')
    view.afterEnd(1000)
    expect(output.screen).toContain('◇  after finished in 1s')
  })

  it('narrowing a reflowing terminal leaves no stale row of the wrapped spinner line', () => {
    const { output, view } = setup({ columns: 50 })
    const terminal = new Terminal(50, 24)
    view.progress('download', 1, 3, 'acme/app-testdata v2 with a long name')
    terminal.write(output.text)
    const drawn = output.chunks.length
    terminal.resize(30, 24)
    output.columns = 30
    output.emit('resize')
    vi.advanceTimersByTime(80)
    terminal.write(output.chunks.slice(drawn).join(''))
    expect(terminal.text()).toBe('◐  Downloading seed app-test…')
  })

  it('keeps redrawing a wrapped spinner on resize for phases after the after log, until stopped', () => {
    const { output, view } = setup({ columns: 50 })
    const terminal = new Terminal(50, 24)
    view.progress('after', 0, undefined, 'pnpm migrate')
    view.afterLine('Applying migration 1')
    view.afterEnd(750)
    view.progress('download', 1, 3, 'acme/app-testdata v2 with a long name')
    terminal.write(output.text)
    const drawn = output.chunks.length
    terminal.resize(30, 24)
    output.columns = 30
    output.emit('resize')
    vi.advanceTimersByTime(80)
    terminal.write(output.chunks.slice(drawn).join(''))
    expect(terminal.text().split('\n').at(-1)).toBe('◐  Downloading seed app-test…')
    expect(terminal.text().split('Downloading')).toHaveLength(2)
    view.stop(true)
    expect(output.listenerCount('resize')).toBe(0)
  })

  it('narrowing a terminal that does not reflow (xterm) erases only the spinner row, nothing above', () => {
    const { output, view } = setup({ columns: 50, reflows: false })
    output.write('earlier output\n')
    view.progress('download', 1, 3, 'acme/app-testdata v2 with a long name')
    const drawn = output.chunks.length
    output.columns = 30
    output.emit('resize')
    vi.advanceTimersByTime(80)
    expect(output.chunks.slice(drawn).join('')).not.toContain('\u001B[1A')
    expect(output.screen).toBe('earlier output\n◐  Downloading seed app-test…')
  })

  it('narrowing a terminal that does not reflow (xterm) during the after log keeps the output above it', () => {
    const { output, view } = setup({ columns: 60, reflows: false })
    output.write('earlier output\n')
    view.progress('after', 0, undefined, 'pnpm x')
    view.afterLine('a long line from the after command that fills the row')
    view.afterLine('another long line from the after command, also wide')
    output.columns = 30
    output.emit('resize')
    vi.advanceTimersByTime(200)
    const rows = output.screen.split('\n')
    expect(rows[0]).toBe('earlier output')
    expect(rows[1]).toBe('◇  after: pnpm x')
    expect(rows.slice(4)).toEqual([
      '│',
      '◆  after: pnpm x',
      '│  a long line from the afte…',
      '│  another long line from th…',
    ])
  })

  it('tells how many after lines its last block showed: fewer than kept on a short terminal', () => {
    const { output, view } = setup()
    view.progress('after', 0, undefined, 'pnpm x')
    for (let index = 0; index < 10; index++)
      view.afterLine(`line ${index}`)
    expect(view.afterShown).toBe(8)
    output.rows = 6
    view.afterEnd(1000)
    expect(view.afterShown).toBe(3)
  })

  it('knows the terminals that reflow', () => {
    expect(terminalReflows({ TMUX: '/tmp/tmux-1000/default,1,0' })).toBe(true)
    expect(terminalReflows({ TERM_PROGRAM: 'iTerm.app' })).toBe(true)
    expect(terminalReflows({ VTE_VERSION: '7600' })).toBe(true)
    expect(terminalReflows({ ALACRITTY_WINDOW_ID: '94371' })).toBe(true)
    expect(terminalReflows({ ALACRITTY_SOCKET: '/run/user/1000/Alacritty-wayland-1.sock' })).toBe(true)
    expect(terminalReflows({ WT_SESSION: '0b8c7a52-1f43-4c2e-9d63-6a1e2f0c5b11' })).toBe(true)
    expect(terminalReflows({ KONSOLE_VERSION: '240802' })).toBe(true)
    expect(terminalReflows({ TERM: 'foot' })).toBe(true)
    expect(terminalReflows({ TERM: 'foot-extra' })).toBe(true)
    expect(terminalReflows({ TERM: 'xterm-256color' })).toBe(false)
    expect(terminalReflows({ TERM: 'rxvt-unicode-256color' })).toBe(false)
  })

  it('shows one capitalized spinner line and leaves nothing behind when stopped', () => {
    const { output, view, stdout } = setup()
    view.progress('resolve')
    expect(output.screen).toBe('◒  Resolving seed')
    vi.advanceTimersByTime(80)
    expect(output.screen).toBe('◐  Resolving seed')
    view.progress('apply', 2, 4, 'structure.sql')
    expect(output.screen).toBe('◐  Applying SQL statements structure.sql 2 / 4')
    view.progress('checks')
    view.stop(true)
    expect(output.screen).toBe('')
    expect(output.plain).not.toContain('◇')
    const before = output.chunks.length
    vi.advanceTimersByTime(500)
    expect(output.chunks.length).toBe(before)
    expect(stdout).not.toHaveBeenCalled()
  })

  it('a failed phase leaves no ▲ line: the spinner goes, the ✗ result block ends it', () => {
    const { output, view } = setup()
    view.progress('checks')
    view.stop(false)
    expect(output.screen).toBe('')
    expect(output.plain).not.toContain('▲')
  })

  it('ends quietly when stopped while paused', () => {
    const { output, view } = setup()
    view.progress('resolve')
    view.pause()
    const before = output.text.length
    view.stop(false)
    expect(output.text.slice(before)).toBe('')
    expect(output.screen).toBe('')
  })

  it('erases the line on pause and redraws on resume', () => {
    const { output, view } = setup()
    view.progress('resolve')
    view.pause()
    expect(output.screen).toBe('')
    const paused = output.chunks.length
    vi.advanceTimersByTime(400)
    expect(output.chunks.length).toBe(paused)
    view.resume()
    expect(output.screen).toBe('◒  Resolving seed')
    vi.advanceTimersByTime(80)
    expect(output.chunks.length).toBeGreaterThan(paused + 1)
    view.stop(true)
  })

  it('shows the elapsed time in the after heading while the command runs', () => {
    const { output, view } = setup()
    view.progress('after', 0, undefined, 'pnpm x')
    expect(output.screen).toBe('◆  after: pnpm x')
    view.progress('after', 5)
    expect(output.screen).toBe('◆  after: pnpm x · 5s')
    view.afterLine('line 1')
    view.progress('after', 65)
    expect(output.screen).toBe('◆  after: pnpm x · 1m 5s\n│  line 1')
  })

  it('replaces the spinner with the after log, escapes control characters and keeps the last 8 lines', () => {
    const { output, view } = setup()
    view.progress('checks')
    view.progress('after')
    // The staged server starts: still the spinner line.
    expect(output.screen).toBe('◒  Running after')
    view.progress('after', 0, undefined, 'pnpm prisma migrate deploy')
    expect(output.screen).toBe('◆  after: pnpm prisma migrate deploy')
    for (let index = 1; index <= 12; index++) {
      view.afterLine(`line ${index}`)
      view.afterLine('   ')
    }
    view.afterLine('bad \u0007 bell')
    expect(output.screen.split('\n').slice(0, 2)).toEqual(['◆  after: pnpm prisma migrate deploy', '│  … 5 earlier lines'])
    time = 2500
    view.stop(true)
    const rows = output.screen.split('\n')
    expect(rows[0]).toBe('◇  after finished in 2s')
    expect(rows[1]).toBe('│  … 5 earlier lines')
    expect(rows.slice(2)).toHaveLength(8)
    expect(rows[2]).toBe('│  line 6')
    expect(rows.at(-1)).toBe('│  bad \\u0007 bell')
    expect(output.text).not.toContain('\u0007')
  })

  it('keeps the after log on error', () => {
    const { output, view } = setup()
    view.afterLine('Error: P3009 migrate found failed migrations')
    time = 1000
    view.stop(false)
    expect(output.screen).toBe('✗  after failed after 1s\n│  Error: P3009 migrate found failed migrations')
  })

  it('fits the spinner line to the terminal width and shows file names, not paths', () => {
    const { output, view } = setup({ columns: 40 })
    view.progress('refresh', undefined, undefined, '/very/long/path/to/the/project/.sidegres/seed/files/refresh.sql')
    vi.advanceTimersByTime(80)
    expect(output.screen.length).toBeLessThan(40)
    expect(output.plain).not.toContain('/very/long')
    expect(output.plain).toContain('refresh.sql')
    view.stop(true)
    const long = setup({ columns: 30 })
    long.view.progress('apply', 1, 2, 'a-statement-file-name-that-does-not-fit.sql')
    expect(long.output.screen).toContain('…')
    expect(long.output.screen.length).toBeLessThan(30)
    long.view.stop(true)
  })

  it('titles the log with the full command, fitted to the width', () => {
    const { output, view } = setup({ columns: 40 })
    view.progress('after')
    view.progress('after', 0, undefined, 'pnpm prisma migrate deploy --schema ./prisma/schema.prisma')
    view.afterLine('applied')
    const [title, line] = output.screen.split('\n')
    expect(title).toMatch(/^◆ {2}after: pnpm prisma migrate deploy.*…$/)
    expect(title?.length).toBeLessThan(40)
    expect(line).toBe('│  applied')
    view.stop(true)
  })

  it('closes the log as finished when a later phase arrives and resumes the spinner line', () => {
    const { output, view } = setup()
    view.progress('after', 0)
    view.afterLine('migrated')
    time = 3000
    view.progress('checks')
    expect(output.screen).toBe('◇  after finished in 3s\n│  migrated\n◒  Running seed checks')
    view.stop(false)
    expect(output.screen).toBe('◇  after finished in 3s\n│  migrated')
  })

  it('uses the duration reported by the service for the finished log', () => {
    const { output, view } = setup()
    view.progress('after', 0)
    view.afterLine('migrated')
    time = 9000
    view.afterEnd(6400)
    expect(output.screen).toContain('after finished in 6s')
    view.afterLine('late line')
    expect(output.plain).not.toContain('late line')
    view.stop(true)
  })

  it('does not print the after log twice on shutdown', () => {
    const controller = new AbortController()
    const { output, view } = setup({ signal: controller.signal })
    view.progress('after', 0)
    view.afterLine('slow line 1')
    view.afterLine('slow line 2')
    controller.abort()
    view.afterLine('slow line 3')
    const before = output.text.length
    view.stop(false)
    const raw = output.text.slice(before)
    // One line ends the block: no erasing, no repeated log.
    expect(stripVTControlCharacters(raw)).toBe('✗  after aborted\n')
    expect(raw).not.toContain('\u001B[1A')
    expect(output.plain).not.toContain('slow line 3')
  })
})
