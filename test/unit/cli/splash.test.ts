import type { SplashInput, TmuxQuery } from '../../../src/cli/ui/splash.ts'
import type { SplashGate } from '../../../src/cli/ui/splashGate.ts'
import { EventEmitter } from 'node:events'
import { stripVTControlCharacters } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStartSeedUi } from '../../../src/cli/startSeed.ts'
import { createOutputHold, detectGraphics, kittyDelete, kittyImage, renderSplashFrame, splashLayout, startSplash } from '../../../src/cli/ui/splash.ts'
import { shouldShowSplash } from '../../../src/cli/ui/splashGate.ts'

function gate(patch: Partial<SplashGate> = {}): SplashGate {
  return {
    env: { TERM: 'xterm-256color' },
    stdoutTty: true,
    stdinTty: true,
    logLevel: 'info',
    ...patch,
  }
}

function tmuxAnswers(answers: Record<string, string | undefined>): { query: TmuxQuery, calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    query: async (args) => {
      calls.push(args[0] ?? '')
      return answers[args[0] ?? '']
    },
  }
}

describe('splash gate', () => {
  it('shows on an interactive terminal', () => {
    expect(shouldShowSplash(gate())).toBe(true)
  })

  it.each<[string, Partial<SplashGate>]>([
    [
      'stdout not a TTY',
      { stdoutTty: false },
    ],
    [
      'stdin not a TTY',
      { stdinTty: false },
    ],
    [
      'silent',
      { logLevel: 'silent' },
    ],
    [
      'dumb terminal',
      {
        env: { TERM: 'dumb' },
      },
    ],
    [
      'Linux console',
      {
        env: { TERM: 'linux' },
      },
    ],
    [
      'VT100',
      {
        env: { TERM: 'vt100' },
      },
    ],
    [
      'CI',
      {
        env: { CI: 'true' },
      },
    ],
    [
      '--no-splash',
      { splash: false },
    ],
    [
      'SIDEGRES_NO_SPLASH',
      {
        env: { SIDEGRES_NO_SPLASH: '1' },
      },
    ],
  ])('hides when %s', (_, patch) => {
    expect(shouldShowSplash(gate(patch))).toBe(false)
  })

  it('treats empty variables as unset', () => {
    expect(shouldShowSplash(gate({
      env: { CI: '', SIDEGRES_NO_SPLASH: '' },
    }))).toBe(true)
  })
})

describe('splash frames', () => {
  it('skips terminals that are too small', () => {
    expect(splashLayout(13, 24)).toBeNull()
    expect(splashLayout(80, 8)).toBeNull()
  })

  it.each([
    [80, 24, true],
    [120, 40, true],
    [40, 30, false],
    [25, 12, false],
    [14, 9, false],
  ])('centers the frame at %i×%i', (columns, rows, wide) => {
    const layout = splashLayout(columns, rows)
    if (layout === null) {
      throw new Error('expected a layout')
    }
    expect(layout.wide).toBe(wide)
    const frame = renderSplashFrame(layout, { progress: 1, color: false, nativeImage: false })
    const width = frame[0]?.length ?? 0
    expect(frame.every(row => row.length === width)).toBe(true)
    expect(columns - width).toBeGreaterThanOrEqual(layout.left)
    expect(columns - width).toBeLessThanOrEqual(layout.left + 1)
    expect(rows - frame.length - layout.top).toBeGreaterThanOrEqual(layout.top)
    expect(rows - frame.length - layout.top).toBeLessThanOrEqual(layout.top + 1)
    expect(frame.join('')).toMatch(/(?:Starting(?: PostgreSQL)?|Booting)\.\.\./)
  })

  it('animates the wordmark and status with stable geometry', () => {
    const layout = splashLayout(80, 24)
    if (layout === null) {
      throw new Error('expected a layout')
    }
    const first = renderSplashFrame(layout, { progress: 0, color: true, nativeImage: false })
    const last = renderSplashFrame(layout, { progress: 1, color: true, nativeImage: false })
    expect(first.join('')).toContain('\x1B[0;38;2;204;181;250m')
    expect(last.join('')).not.toContain('\x1B[0;38;2;204;181;250m')
    expect(first.map(row => stripVTControlCharacters(row).length))
      .toEqual(last.map(row => stripVTControlCharacters(row).length))
    const plain = last.map(row => stripVTControlCharacters(row)).join('\n')
    expect(plain).toContain('█▀▀ ▀█▀ █▀▄ █▀▀ █▀▀ █▀▄ █▀▀ █▀▀')
    expect(plain).toContain('Starting PostgreSQL...')
  })

  it('leaves a centered space for the native image in a stacked layout', () => {
    const layout = splashLayout(42, 18)
    if (layout === null) {
      throw new Error('expected a layout')
    }
    const frame = renderSplashFrame(layout, { progress: 1, color: false, nativeImage: true })
    expect(frame.slice(0, layout.artRows).every(row => row.trim() === '')).toBe(true)
    expect(layout.logoOffset).toBeGreaterThan(0)
    expect(frame.join('')).toContain('Starting PostgreSQL...')
  })
})

describe('graphics fallback', () => {
  it('uses Kitty graphics in a recognised terminal', async () => {
    expect(await detectGraphics({ TERM: 'xterm-kitty' })).toBe('kitty')
    expect(await detectGraphics({ TERM_PROGRAM: 'ghostty' })).toBe('kitty')
    expect(await detectGraphics({ WEZTERM_PANE: '0' })).toBe('kitty')
  })

  it('falls back to text elsewhere', async () => {
    expect(await detectGraphics({ TERM: 'xterm-256color' })).toBe('text')
  })

  it('uses tmux passthrough when the client supports it', async () => {
    const tmux = tmuxAnswers({ 'display-message': 'xterm-kitty', 'show-options': 'on' })
    expect(await detectGraphics({ TMUX: '/tmp/tmux', TERM: 'tmux-256color' }, tmux.query)).toBe('tmux-kitty')
    expect(tmux.calls).toEqual(['display-message', 'show-options'])
  })

  it('falls back to text in tmux without passthrough or a graphics client', async () => {
    const off = tmuxAnswers({ 'display-message': 'xterm-kitty', 'show-options': 'off' })
    expect(await detectGraphics({ TMUX: '/tmp/tmux' }, off.query)).toBe('text')
    const plain = tmuxAnswers({ 'display-message': 'xterm-256color' })
    expect(await detectGraphics({ TMUX: '/tmp/tmux' }, plain.query)).toBe('text')
    expect(plain.calls).toEqual(['display-message'])
  })

  it('wraps image chunks for tmux', () => {
    const direct = kittyImage(40, 20, false)
    expect(direct.startsWith('\x1B_Ga=T,f=100,q=2,C=1,i=7353,c=40,r=20,m=1;')).toBe(true)
    expect(kittyImage(40, 20, true).startsWith('\x1BPtmux;\x1B\x1B_G')).toBe(true)
  })

  it('deletes the image by id, also through tmux', () => {
    expect(kittyDelete(false)).toBe('\x1B_Ga=d,d=I,i=7353,q=2\x1B\\')
    expect(kittyDelete(true)).toBe('\x1BPtmux;\x1B\x1B_Ga=d,d=I,i=7353,q=2\x1B\x1B\\\x1B\\')
  })
})

describe('splash run', () => {
  beforeEach(() => vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'performance'],
  }))
  afterEach(() => vi.useRealTimers())

  function terminal() {
    const chunks: string[] = []
    const events = new EventEmitter()
    return {
      chunks,
      events,
      output: {
        columns: 80,
        rows: 24,
        write: (chunk: string) => chunks.push(chunk),
        on: events.on.bind(events),
        off: events.off.bind(events),
      },
    }
  }

  const OPEN = '\x1B[?1049h\x1B[?25l'
  const CLOSE = '\x1B[?1049l\x1B[?25h'

  it('releases held output at once when the terminal is too small', () => {
    const { output, chunks } = terminal()
    output.rows = 5
    const hold = createOutputHold()
    hold.wrap(output).write('early\n')
    expect(startSplash({ output, env: {}, color: false, hold })).toBeNull()
    expect(chunks).toEqual(['early\n'])
  })

  it('flushes fast startup logs without drawing or touching the terminal', async () => {
    const { chunks, output } = terminal()
    const fake = fakeInput(false)
    const hold = createOutputHold()
    const tmux = vi.fn<TmuxQuery>()
    const splash = startSplash({
      output,
      env: { TMUX: '/tmp/tmux' },
      color: true,
      hold,
      tmux,
      input: fake.input,
    })
    hold.wrap(output).write('ready\n')
    await vi.advanceTimersByTimeAsync(549)
    expect(chunks).toEqual([])
    splash?.stop()
    splash?.show()
    await vi.runAllTimersAsync()
    expect(chunks).toEqual(['ready\n'])
    expect(fake.modes).toEqual([])
    expect(tmux).not.toHaveBeenCalled()
  })

  it('can show immediately for a new data directory, without reopening at the deadline', async () => {
    const { chunks, output } = terminal()
    const splash = startSplash({ output, env: {}, color: false })
    splash?.show()
    expect(chunks[0]).toContain(OPEN)
    splash?.show()
    await vi.runAllTimersAsync()
    expect(chunks.filter(chunk => chunk.includes(OPEN))).toHaveLength(1)
    splash?.stop()
  })

  it('avoids a late flash when startup unblocks just before it is ready', async () => {
    const { chunks, output } = terminal()
    const splash = startSplash({ output, env: {}, color: false })
    const lateClock = vi.spyOn(performance, 'now').mockReturnValue(900)
    await vi.advanceTimersByTimeAsync(550)
    lateClock.mockRestore()
    splash?.stop()
    await vi.runAllTimersAsync()
    expect(chunks).toEqual([])
  })

  it('stops immediately when the server is ready mid-animation', async () => {
    const { chunks, output } = terminal()
    const hold = createOutputHold()
    const splash = startSplash({ output, env: {}, color: false, hold })
    hold.wrap(output).write('ready\n')
    await vi.advanceTimersByTimeAsync(550)
    expect(chunks[0]).toContain(OPEN)
    await vi.advanceTimersByTimeAsync(96)
    expect(chunks).toHaveLength(3)
    splash?.stop()
    splash?.stop()
    await vi.runAllTimersAsync()
    expect(chunks.slice(3)).toEqual([CLOSE, 'ready\n'])
  })

  it('hands off to the startup seed: the first progress line stops the splash after the held logs', async () => {
    const { chunks, output } = terminal()
    const hold = createOutputHold()
    const splash = startSplash({ output, env: {}, color: false, hold })
    hold.wrap(output).write('log\n')
    await vi.advanceTimersByTimeAsync(550)
    expect(chunks[0]).toContain(OPEN)
    const seedUi = createStartSeedUi({
      output,
      progress: output,
      tty: false,
      signal: new AbortController().signal,
      handOff: () => splash?.stop(),
      confirm: async () => false,
    })
    seedUi.onSeedProgress({ phase: 'resolve' })
    const closed = chunks.indexOf(CLOSE)
    expect(closed).toBeGreaterThan(0)
    expect(chunks.slice(closed)).toEqual([CLOSE, 'log\n', '  resolving seed\n'])
    await vi.runAllTimersAsync()
    expect(chunks.at(-1)).toBe('  resolving seed\n')
  })

  it('keeps the final frame until startup finishes', async () => {
    const { chunks, output } = terminal()
    const splash = startSplash({ output, env: {}, color: false })
    await vi.runAllTimersAsync()
    expect(chunks.at(-1)).toContain('Starting PostgreSQL...')
    expect(chunks.join('')).not.toContain(CLOSE)
    splash?.stop()
    expect(chunks.at(-1)).toBe(CLOSE)
  })

  it('restores the terminal on process exit', async () => {
    const { chunks, output, events } = terminal()
    const hold = createOutputHold()
    let onExit = () => {}
    const splash = startSplash({
      output,
      env: {},
      color: true,
      hold,
      onExit: (listener) => {
        onExit = listener
        return () => {}
      },
    })
    hold.wrap(output).write('info line\n')
    await vi.advanceTimersByTimeAsync(550)
    onExit()
    splash?.stop()
    expect(chunks.slice(1)).toEqual([`\x1B[0m${CLOSE}`, 'info line\n'])
    expect(events.listenerCount('resize')).toBe(0)
  })

  it.each([
    [
      false,
      { TERM: 'xterm-kitty' },
    ],
    [
      true,
      { TMUX: '/tmp/tmux' },
    ],
  ])('places the Kitty image at the centered coordinates, with passthrough %s', async (passthrough, env) => {
    const { chunks, output } = terminal()
    const tmux = tmuxAnswers({ 'display-message': 'xterm-ghostty', 'show-options': 'all' })
    const splash = startSplash({
      output,
      env,
      color: true,
      tmux: tmux.query,
    })
    await vi.runAllTimersAsync()
    const placement = `\x1B[4;5H${kittyImage(36, 18, passthrough)}`
    expect(chunks[1]).toContain(placement)
    expect(chunks.slice(2).some(chunk => chunk.includes(placement))).toBe(false)
    splash?.stop()
    expect(chunks.at(-1)).toBe(`${kittyDelete(passthrough)}\x1B[0m${CLOSE}`)
  })

  it('recenters the artwork on resize and closes when it no longer fits', async () => {
    const { chunks, output, events } = terminal()
    startSplash({
      output,
      env: { TERM: 'xterm-kitty' },
      color: true,
    })
    await vi.runAllTimersAsync()
    output.columns = 100
    output.rows = 30
    events.emit('resize')
    expect(chunks.at(-1)).toContain(`${kittyDelete(false)}\x1B[2J\x1B[7;1H`)
    expect(chunks.at(-1)).toContain(`\x1B[7;15H${kittyImage(36, 18, false)}`)
    output.columns = 10
    events.emit('resize')
    expect(chunks.at(-1)).toBe(`${kittyDelete(false)}\x1B[0m${CLOSE}`)
  })

  it('aborts pending tmux queries on stop', async () => {
    const { output } = terminal()
    const signals: Array<AbortSignal | undefined> = []
    const splash = startSplash({
      output,
      env: { TMUX: '/tmp/tmux', TERM: 'xterm-kitty' },
      color: true,
      tmux: async (_, signal) => {
        signals.push(signal)
        return new Promise<undefined>(() => {})
      },
    })
    await vi.advanceTimersByTimeAsync(550)
    splash?.stop()
    expect(signals).toHaveLength(1)
    expect(signals[0]?.aborted).toBe(true)
  })

  function fakeInput(isRaw: boolean) {
    const events = new EventEmitter()
    const modes: boolean[] = []
    let flowing: boolean | null = null
    const input: SplashInput = {
      isTTY: true,
      isRaw,
      get readableFlowing() {
        return flowing
      },
      setRawMode: (mode) => {
        modes.push(mode)
        input.isRaw = mode
      },
      on: (event, listener) => events.on(event, listener),
      off: (event, listener) => events.off(event, listener),
      resume: () => {
        flowing = true
      },
      pause: () => {
        flowing = false
      },
    }
    return {
      input,
      modes,
      events,
      flowing: () => flowing,
    }
  }

  it('swallows keys in raw mode and restores the previous state', async () => {
    const { chunks, output } = terminal()
    const fake = fakeInput(false)
    let interrupts = 0
    const splash = startSplash({
      output,
      env: {},
      color: false,
      input: fake.input,
      onInterrupt: () => interrupts++,
      onExit: () => () => {},
    })
    await vi.advanceTimersByTimeAsync(550)
    expect(fake.modes).toEqual([true])
    expect(fake.flowing()).toBe(true)
    fake.events.emit('data', 'abc')
    expect(interrupts).toBe(0)
    fake.events.emit('data', '\x03')
    expect(interrupts).toBe(1)
    expect(chunks.at(-1)).toBe(CLOSE)
    splash?.stop()
    expect(fake.modes).toEqual([true, false])
    expect(fake.input.isRaw).toBe(false)
    expect(fake.flowing()).toBe(false)
    expect(fake.events.listenerCount('data')).toBe(0)
    expect(chunks.join('')).not.toContain('abc')
  })

  it('keeps raw mode when it was already on', async () => {
    const { output } = terminal()
    const fake = fakeInput(true)
    const splash = startSplash({
      output,
      env: {},
      color: false,
      input: fake.input,
      onExit: () => () => {},
    })
    await vi.advanceTimersByTimeAsync(550)
    splash?.stop()
    expect(fake.modes).toEqual([true, true])
  })

  it('leaves non-TTY input alone', async () => {
    const { output } = terminal()
    const fake = fakeInput(false)
    fake.input.isTTY = false
    const splash = startSplash({
      output,
      env: {},
      color: false,
      input: fake.input,
      onExit: () => () => {},
    })
    await vi.advanceTimersByTimeAsync(550)
    splash?.stop()
    expect(fake.modes).toEqual([])
    expect(fake.flowing()).toBeNull()
  })
})
