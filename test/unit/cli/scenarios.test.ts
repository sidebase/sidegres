import type { ScenarioHandle, Size } from '../../helpers/scenario.ts'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SidegresError } from '../../../src/errors.ts'
import { createScenario, START } from '../../helpers/scenario.ts'

// Timestamps in snapshots.
process.env.TZ = 'UTC'

// No file exists, answered without real I/O: fake timers and flushes alone settle every step.
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...original,
    access: async () => Promise.reject(new Error('ENOENT')),
  }
})

// 80x20 has no room for a log section: the fallback (log lines print below the start screen, which then stops).
const SIZES: ReadonlyArray<Size & { fallback: boolean }> = [
  { columns: 80, rows: 40, fallback: false },
  { columns: 50, rows: 40, fallback: false },
  { columns: 80, rows: 20, fallback: true },
]

type State = 'home' | 'launcher' | 'seed menu' | 'text prompt' | 'confirm' | 'running (spinner)' | 'running (after log)' | 'psql'
type End = 'home' | 'quit'

interface Event {
  name: string
  run: (h: ScenarioHandle) => Promise<void>
  /** The event quits. */
  quits?: boolean
  /** The event's own script returns home (or quits); no `leave` after it. */
  leaves?: boolean
}

const ENTER: Record<State, (h: ScenarioHandle) => Promise<void>> = {
  'home': async () => {},
  'launcher': h => h.press('\r'),
  'seed menu': h => h.press('t'),
  'text prompt': h => h.press('e'),
  'confirm': async (h) => {
    await h.press('r')
    await h.press('\r')
  },
  'running (spinner)': async (h) => {
    h.gateSeed()
    await h.press('t')
    await h.press('s')
  },
  'running (after log)': async (h) => {
    h.gateSeed()
    await h.press('t')
    await h.press('s')
    await h.openSeedGate()
  },
  'psql': async (h) => {
    expect(h.terminal.bracketedPaste).toBe(true)
    await h.press('p')
  },
}

const LEAVE: Record<State, (h: ScenarioHandle) => Promise<void>> = {
  'home': async () => {},
  'launcher': h => h.press('\u001B'),
  'seed menu': h => h.press('\u001B'),
  'text prompt': h => h.press('\u001B'),
  'confirm': h => h.press('\u001B'),
  'running (spinner)': async (h) => {
    await h.openSeedGate()
    await h.openSeedGate()
    await h.press('\u001B')
  },
  'running (after log)': async (h) => {
    await h.openSeedGate()
    await h.press('\u001B')
  },
  'psql': h => h.closePsql(),
}

const COMMON: readonly Event[] = [
  {
    name: 'info line',
    run: h => h.log('info', 'an info line'),
  },
  {
    name: 'warn line',
    run: h => h.log('warn', 'a warning line'),
  },
  {
    name: 'error line',
    run: h => h.log('error', 'an error line'),
  },
  {
    name: 'debug line (debug on)',
    run: async (h) => {
      h.logger.setLevel('debug')
      await h.log('debug', '[#1] 0ms SELECT 1')
    },
  },
  {
    name: 'burst of 40 lines',
    run: h => h.burst(40),
  },
  {
    name: 'long multi-line warning',
    run: h => h.log('warn', `${'a long warning that does not fit in one row '.repeat(2)}\nsecond line\twith a tab`),
  },
  {
    name: 'resize narrower',
    run: h => h.resize({ columns: h.size.columns - 12 }),
  },
  {
    name: 'connect and disconnect',
    run: async (h) => {
      await h.connect('load-test')
      await h.tick()
      await h.disconnect()
      await h.tick()
    },
  },
  {
    name: 'Ctrl+C',
    run: h => h.press('\u0003'),
    quits: true,
  },
  {
    name: 'quit by signal',
    run: h => h.signal(),
    quits: true,
  },
]

/** Each action to its end; at home a direct key returns home. */
function actions(fromLauncher: boolean): Event[] {
  const back = async (h: ScenarioHandle) => {
    if (fromLauncher)
      await h.press('\u001B')
  }
  const key = (letter: string, steps: (h: ScenarioHandle) => Promise<void> = async () => {}): Event => ({
    name: `action ${letter}`,
    leaves: true,
    run: async (h) => {
      await h.press(letter)
      await steps(h)
      await back(h)
    },
  })
  return [
    key('e', h => h.press('\r')),
    {
      name: 'action e fails',
      leaves: true,
      run: async (h) => {
        h.transfer.export.mockRejectedValueOnce(new SidegresError('EXPORT_FAILED', 'disk full'))
        await h.press('e')
        await h.log('error', 'export failed: disk full')
        await h.press('\r')
        await back(h)
      },
    },
    key('s', h => h.press('\r')),
    key('r', async (h) => {
      await h.press('\r')
      await h.press('y')
    }),
    key('c', h => h.press('y')),
    key('t', h => h.press('\u001B')),
    key('d'),
    key('u'),
    key('g'),
    key('l'),
    key('p', h => h.closePsql()),
    key('h'),
    {
      name: 'action q',
      run: h => h.press('q'),
      quits: true,
    },
  ]
}

const EVENTS: Record<State, readonly Event[]> = {
  'home': [
    ...COMMON,
    {
      name: 'd on and off',
      run: async (h) => {
        await h.press('d')
        await h.log('debug', '[#1] 0ms SELECT 1')
        await h.press('d')
      },
    },
    {
      name: 'Esc',
      run: h => h.press('\u001B'),
    },
    {
      name: 'unknown key',
      run: h => h.press('x'),
    },
    {
      name: 'paste',
      run: h => h.paste('qdg'),
    },
    ...actions(false),
  ],
  'launcher': [
    ...COMMON,
    {
      name: 'paste',
      run: h => h.paste('qdg'),
    },
    ...actions(true),
  ],
  'seed menu': [
    ...COMMON,
    {
      name: 'paste',
      run: h => h.paste('qdg'),
    },
    {
      name: 'q',
      run: h => h.press('q'),
      quits: true,
    },
  ],
  'text prompt': [
    ...COMMON,
    {
      name: 'paste, then Enter',
      leaves: true,
      run: async (h) => {
        await h.paste('-pasted')
        await h.press('\r')
      },
    },
    {
      name: 'q d g l typed, then Enter',
      leaves: true,
      run: async (h) => {
        await h.press('qdgl')
        await h.press('\r')
      },
    },
    {
      name: 'Enter with the default',
      run: h => h.press('\r'),
      leaves: true,
    },
  ],
  'confirm': [
    ...COMMON,
    {
      name: 'paste (ignored)',
      run: h => h.paste('yq'),
    },
    {
      name: 'no',
      run: h => h.press('n'),
      leaves: true,
    },
    {
      name: 'q',
      run: h => h.press('q'),
      quits: true,
    },
  ],
  'running (spinner)': [
    ...COMMON,
    {
      name: 'keys ignored (q g Esc)',
      run: async (h) => {
        await h.press('q')
        await h.press('g')
        await h.press('\u001B')
      },
    },
  ],
  'running (after log)': [
    ...COMMON,
    {
      name: 'keys ignored (q g)',
      run: async (h) => {
        await h.press('q')
        await h.press('g')
      },
    },
  ],
  'psql': [
    {
      name: 'info line',
      run: h => h.log('info', 'an info line'),
    },
    {
      // Its own path: the resize hold nests in the psql pause; the new view prints once psql closes.
      name: 'resize narrower, a line',
      run: async (h) => {
        await h.resize({ columns: h.size.columns - 12 })
        await h.log('info', 'after the resize')
      },
    },
    {
      name: 'warn line',
      run: h => h.log('warn', 'a warning line'),
    },
    {
      name: 'burst of 40 lines',
      run: h => h.burst(40),
    },
    {
      // psql reads the terminal: the TUI's input is paused, raw mode and paste mode off. Pressing keys would replay them later.
      name: 'keys go to psql',
      run: async (h) => {
        expect(h.input.isPaused()).toBe(true)
        expect(h.input.isRaw).toBe(false)
        expect(h.terminal.bracketedPaste).toBe(false)
        await h.tick()
      },
    },
    {
      name: 'quit by signal',
      run: h => h.signal(),
      quits: true,
    },
  ],
}

/** Several events in a row, from home. */
const STORIES: ReadonlyArray<Event & { name: string }> = [
  {
    name: 'a log line while a resize settles, then another',
    run: async (h) => {
      await h.resize({ columns: h.size.columns - 10 }, 100)
      await h.log('info', 'during the settle')
      await h.tick(400)
      await h.log('info', 'after the settle')
    },
  },
  {
    name: 'd in place, a connection, the launcher, g',
    run: async (h) => {
      await h.press('d')
      await h.connect('load-test')
      await h.tick()
      await h.press('\r')
      await h.press('g')
      await h.press('\u001B')
    },
  },
  {
    name: 'a log line, l, another line',
    run: async (h) => {
      await h.log('info', 'before the clear')
      await h.press('l')
      await h.log('info', 'after the clear')
    },
  },
  {
    name: '30 lines, then g',
    run: async (h) => {
      await h.burst(30)
      await h.press('g')
    },
  },
  {
    name: 'two quick resizes in the launcher, a line, Esc',
    run: async (h) => {
      await h.press('\r')
      await h.resize({ columns: h.size.columns - 6 }, 100)
      await h.resize({ columns: h.size.columns - 6 }, 100)
      await h.log('warn', 'while resizing')
      await h.tick(400)
      await h.press('\u001B')
    },
  },
  {
    // The launcher below a full view scrolls the top of its region off the screen.
    name: 'full log section, the launcher, Esc, two redraws',
    run: async (h) => {
      await h.press('d')
      await h.connect('load-test')
      await h.connect('prisma')
      await h.connect('psql')
      await h.connect('studio')
      await h.connect('worker')
      await h.tick()
      await h.burst(20)
      await h.press('\r')
      await h.press('\u001B')
      await h.log('info', 'after the launcher')
      await h.tick()
      await h.tick()
    },
  },
  {
    name: 'full log section, the seed menu, Esc, two redraws',
    run: async (h) => {
      await h.press('d')
      await h.connect('load-test')
      await h.connect('prisma')
      await h.connect('psql')
      await h.connect('studio')
      await h.connect('worker')
      await h.tick()
      await h.burst(20)
      await h.press('t')
      await h.press('\u001B')
      await h.log('info', 'after the seed menu')
      await h.tick()
      await h.tick()
    },
  },
  {
    // Taller than the start screen above the status also at 50 columns.
    name: 'full log section, launcher, seed menu, Esc, Esc, two redraws',
    run: async (h) => {
      await h.press('d')
      await h.connect('load-test')
      await h.tick()
      await h.burst(20)
      await h.press('\r')
      await h.press('t')
      await h.press('\u001B')
      await h.press('\u001B')
      await h.log('info', 'after the menus')
      await h.tick()
      await h.tick()
    },
  },
  {
    name: 'two quick resizes in the launcher, Esc',
    run: async (h) => {
      await h.connect('load-test')
      await h.tick()
      const { columns } = h.size
      await h.press('\r')
      await h.resize({ columns: columns - 6 }, 50)
      await h.resize({ columns: columns - 10 }, 400)
      await h.press('\u001B')
      await h.log('info', 'after the launcher')
      await h.tick()
      await h.tick()
    },
  },
  {
    name: 'an action, then q right after it',
    quits: true,
    run: async (h) => {
      await h.press('u')
      await h.log('info', 'just before quitting')
      await h.press('q')
    },
  },
]

/** Combinations left out of the matrix, and why. */
export const SKIPPED: ReadonlyArray<readonly [State | 'all', string, string]> = [
  ['seed menu', 'd / l / g / Esc as events', 'seed menu keys are s f d r u v (d = refresh with other values), g and l do nothing there; Esc is its leave step'],
  ['seed menu', 'its actions (f d r u v)', 'each runs a seed flow like s; covered by the seed menu tests in interactive.test.ts'],
  ['seed menu', 'launcher actions', 'not reachable from the seed menu'],
  ['text prompt', 'd / l / g / q as shortcuts', 'typed into the field (covered by "q d g l typed, then Enter")'],
  ['confirm', 'd / l / g', 'a confirm takes only y, n, Enter, Esc, q'],
  ['running (spinner)', 'd / l / paste', 'shortcuts are off while an action runs (keypress listener removed); covered by "keys ignored"'],
  ['running (after log)', 'Esc / paste', 'same as the spinner state'],
  ['psql', 'Ctrl+C', 'reaches psql as SIGINT; the TUI ignores interrupts while psql runs, no keypress reaches it'],
  ['psql', 'error / debug lines, connect', 'held like info and warn lines while psql owns the terminal'],
  ['all', 'resize wider', 'same path as narrower (settle, then a new view at home)'],
  ['all', 'Ctrl+Z / SIGCONT', 'needs process signals; covered in interactive.test.ts'],
  ['all', 'Ctrl+L', 'same handler as l'],
]

const RAW_LOG = /^\d\d:\d\d:\d\d\.\d{3} (?:debug|info |warn |error) /
const FOOTER_LINE = /^(?:└ {2}| {2})Enter actions · h help · q quit$/
const VIEW_HEAD = /^[┌◇] {2}sidegres /
const STATUS_START = /^│ {2}uptime /

function lastIndex(rows: readonly string[], pattern: RegExp) {
  for (let index = rows.length - 1; index >= 0; index--) {
    if (pattern.test(rows[index] ?? ''))
      return index
  }
  return -1
}

/** Rows above the last start screen's status never change, except after a clear (`l`) or a resize (reflow). */
function checkStableRows(frames: ReadonlyArray<{ text: string, resized: boolean }>) {
  for (let index = 1; index < frames.length; index++) {
    if (frames[index]?.resized === true)
      continue
    const before = (frames[index - 1]?.text ?? '').split('\n')
    const after = (frames[index]?.text ?? '').split('\n')
    // `l` cleared the screen: a new history starts.
    if (after.length < before.length && !after.join('\n').startsWith(before.slice(0, 3).join('\n')))
      continue
    const protectedRows = Math.max(0, lastIndex(before, STATUS_START))
    expect(after.slice(0, protectedRows), `frame ${index}`).toEqual(before.slice(0, protectedRows))
  }
}

/**
 * Every start screen from its head to its footer: one uptime row, then status rows without repeats, then at most one log
 * section (`│`, `│  log`, optional `… N earlier`, at most 15 log rows), then `│` and the footer. A redraw that misses
 * its rows leaves extra rows here.
 */
function checkViews(rows: readonly string[]) {
  // Status rows only inside a view: a redraw below a footer without its head leaves them there.
  rows.forEach((row, index) => {
    if (!STATUS_START.test(row))
      return
    const head = lastIndex(rows.slice(0, index), VIEW_HEAD)
    const footer = lastIndex(rows.slice(0, index), FOOTER_LINE)
    expect(head > footer, `uptime row ${index} outside a view`).toBe(true)
  })
  rows.forEach((row, head) => {
    if (!VIEW_HEAD.test(row))
      return
    const footer = rows.findIndex((candidate, index) => index > head && FOOTER_LINE.test(candidate))
    const nextHead = rows.findIndex((candidate, index) => index > head && VIEW_HEAD.test(candidate))
    if (footer === -1 || (nextHead !== -1 && nextHead < footer))
      return
    const view = rows.slice(head, footer + 1)
    const uptime = view.findIndex(line => STATUS_START.test(line))
    expect(view.filter(line => STATUS_START.test(line)), `uptime rows in the view at row ${head}`).toHaveLength(1)
    expect(view.filter(line => line === '│  log').length, `log headers in the view at row ${head}`).toBeLessThanOrEqual(1)
    const tail = view.slice(uptime)
    const blank = tail.indexOf('│')
    const status = tail.slice(0, blank)
    expect(new Set(status).size, `repeated status rows in the view at row ${head}`).toBe(status.length)
    expect(status.every(line => line.startsWith('│  ') && line !== '│  log')).toBe(true)
    const after = tail.slice(blank)
    if (after.length === 2) {
      expect(after).toEqual([
        '│',
        expect.stringMatching(FOOTER_LINE),
      ])
      return
    }
    expect(after[0]).toBe('│')
    expect(after[1]).toBe('│  log')
    expect(after.at(-2)).toBe('│')
    const logRows = after.slice(2, -2)
    const entries = logRows[0]?.startsWith('│  … ') === true
      ? logRows.slice(1)
      : logRows
    expect(entries.length, `log rows in the view at row ${head}`).toBeGreaterThan(0)
    expect(logRows.length).toBeLessThanOrEqual(15)
    expect(entries.every(line => /^│ {2}(?:\d\d:\d\d:\d\d |\s{15})/.test(line)), `log rows in the view at row ${head}`).toBe(true)
  })
}

function checkFrame(text: string, fallback: boolean) {
  const rows = text.split('\n')
  checkViews(rows)
  // Log lines print as raw rows only without room for a log section, or held ones right before the quit line.
  if (!fallback && !rows.includes('■  Shutting down'))
    expect(rows.filter(row => RAW_LOG.test(row)), 'raw log rows').toEqual([])
  for (let index = 1; index < rows.length; index++) {
    // Rule I: one `│` between blocks, never two.
    expect(rows[index] === '│' && rows[index - 1] === '│', `double │ at row ${index}`).toBe(false)
    // Rule D: never two footers in a row.
    expect(FOOTER_LINE.test(rows[index] ?? '') && FOOTER_LINE.test(rows[index - 1] ?? ''), `two footers at row ${index}`).toBe(false)
  }
}

async function checkEnd(h: ScenarioHandle, end: End, fallback: boolean) {
  // Without room for a log section, a new start screen follows log lines (also held ones) once they settle.
  if (fallback && end !== 'quit')
    await h.tick(2000)
  const rows = h.screen().split('\n')
  if (end === 'quit') {
    expect(rows.at(-1)).toBe('■  Shutting down')
    expect(rows.filter(row => row === '■  Shutting down')).toHaveLength(1)
    return
  }
  const head = lastIndex(rows, VIEW_HEAD)
  expect(head, 'a start screen at home').toBeGreaterThanOrEqual(0)
  const below = rows.slice(head)
  const rawBelow = below.some(row => RAW_LOG.test(row))
  // Home: one footer after the start screen, the last line unless log lines followed it (fallback).
  expect(below.filter(row => FOOTER_LINE.test(row)), 'footers after the start screen').toHaveLength(1)
  if (!rawBelow)
    expect(rows.at(-1)).toMatch(FOOTER_LINE)
  // The start screen is the last block: no action block or menu after it.
  expect(below.filter(row => /^[◆✓✗■]|^◇ {2}(?!sidegres)/.test(row))).toEqual([])
  if (!fallback)
    expect(below.filter(row => row.startsWith('── log'))).toEqual([])
  // Live or not: a tick moves the clock; only a live view redraws its uptime.
  const before = h.screen()
  await h.tick(1000)
  const after = h.screen()
  const live = before !== after
  // The final screen.
  checkFrame(after, fallback)
  const afterRows = after.split('\n')
  expect(lastIndex(afterRows, VIEW_HEAD), 'the start screen stays the last view').toBe(head)
  expect(afterRows.slice(head).filter(row => FOOTER_LINE.test(row)), 'footers after the start screen, a tick later').toHaveLength(1)
  if (rawBelow) {
    // Log lines below a start screen only when it has no room for a log section (fallback), and then it is not live.
    expect(fallback, 'raw log lines below a live view').toBe(true)
    expect(live).toBe(false)
  }
  else {
    expect(live, 'home is live').toBe(true)
    expect(after.split('\n').slice(0, lastIndex(rows, STATUS_START))).toEqual(rows.slice(0, lastIndex(rows, STATUS_START)))
  }
}

const STATES: readonly State[] = [
  'home',
  'launcher',
  'seed menu',
  'text prompt',
  'confirm',
  'running (spinner)',
  'running (after log)',
  'psql',
]
const SCENARIOS = STATES.flatMap(state => EVENTS[state].map(event => ({ state, event })))
const RUNS = [
  ...SCENARIOS.map(({ state, event }) => ({ name: `${state} × ${event.name}`, state, event })),
  ...STORIES.map(event => ({ name: `story: ${event.name}`, state: 'home' as const, event })),
]

describe.each(SIZES)('scenario matrix at $columns x $rows', (size) => {
  const closers: Array<() => void> = []

  beforeEach(() => {
    // The emulated terminal reflows like tmux.
    vi.stubEnv('TMUX', '/tmp/tmux-test,1,0')
    vi.useFakeTimers({
      toFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'Date',
      ],
      now: START,
    })
  })

  afterEach(() => {
    for (const close of closers.splice(0))
      close()
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it.each(RUNS.map(run => [run.name, run] as const))('%s', async (_name, { state, event }) => {
    const { handle: h, start } = createScenario(size)
    const keys = await start()
    closers.push(() => keys.close())
    try {
      await ENTER[state](h)
      await event.run(h)
      if (event.quits !== true && event.leaves !== true)
        await LEAVE[state](h)
      for (const frame of h.frames)
        checkFrame(frame.text, size.fallback)
      checkStableRows(h.frames)
      await checkEnd(h, event.quits === true
        ? 'quit'
        : 'home', size.fallback)
    }
    catch (error) {
      throw new Error(`${error instanceof Error
        ? error.message
        : String(error)}\n--- screen ---\n${h.screen()}`, { cause: error })
    }
  })
})
