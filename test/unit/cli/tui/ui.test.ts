import type { TuiSessionOptions } from '../../../../src/cli/tui/ui.ts'
import { stripVTControlCharacters } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createGuide } from '../../../../src/cli/tui/guide.ts'
import { createTuiSession } from '../../../../src/cli/tui/ui.ts'
import { createCliLogger } from '../../../../src/cli/ui/logger.ts'
import { wrapWords } from '../../../../src/cli/ui/wrap.ts'
import { FakeTty, flush, screen, textSink, useKnownTerminal } from '../../../helpers/fakeTty.ts'

useKnownTerminal()

const measured = vi.hoisted(() => ({ chars: 0 }))

vi.mock('fast-string-width', async (importOriginal) => {
  const original = await importOriginal<typeof import('fast-string-width')>()
  return {
    default: (...args: Parameters<typeof original.default>) => {
      measured.chars += args[0].length
      return original.default(...args)
    },
  }
})

const sessions: Array<() => void> = []
afterEach(() => {
  for (const dispose of sessions.splice(0)) {
    dispose()
  }
})

function setup(overrides: Partial<TuiSessionOptions> = {}, columns = 80) {
  const input = new FakeTty()
  const output = Object.assign(textSink(), { columns, rows: 30 })
  const logs = textSink()
  const logger = createCliLogger({
    level: 'info',
    tty: false,
    noColor: true,
    stdout: logs,
    stderr: logs,
  })
  const onInterrupt = vi.fn()
  const controller = new AbortController()
  const session = createTuiSession({
    input,
    output,
    logger,
    signal: controller.signal,
    onInterrupt,
    ...overrides,
  })
  sessions.push(() => session.dispose())
  return {
    input,
    output,
    logs,
    logger,
    onInterrupt,
    controller,
    session,
    plain: () => screen(output.text),
  }
}

/** Lets clack render and its readline attach before keys are pressed. */
async function press(input: FakeTty, keys: string) {
  await flush()
  input.press(keys)
  await flush()
}

/** A bare ESC is reported after 50 ms. */
async function escape(input: FakeTty) {
  await press(input, '\u001B')
  await new Promise(resolve => setTimeout(resolve, 80))
}

const MENU = [
  { value: 'seed', label: 'Seed again', hint: 'replace the data' },
  {
    value: 'refresh',
    label: 'Refresh',
    disabled: true,
    hint: 'no refresh step',
  },
  { value: 'verify', label: 'Verify' },
] as const

describe('tui session: menu (contract B)', () => {
  it('shows the letter, the radio, dims disabled rows with the reason and the usage row', async () => {
    const { input, session, plain } = setup()
    const answer = session.menu({
      title: 'Seed menu',
      header: ['acme/data v1', 'seeded today'],
      options: [...MENU],
    })
    await flush()
    expect(plain()).toContain('◆  Seed menu\n│  acme/data v1\n│  seeded today\n│\n│  ● s  Seed again  replace the data\n│  ○ r  Refresh     no refresh step\n│  ○ v  Verify\n│  ↑↓ Enter · letter · Esc back\n└')
    await press(input, 'v')
    expect(await answer).toBe('verify')
  })

  it('submits a letter and collapses to one row', async () => {
    const { input, session, plain } = setup()
    const answer = session.menu({
      title: 'Seed menu',
      options: [...MENU],
    })
    await press(input, 'v')
    expect(await answer).toBe('verify')
    expect(plain().trimEnd().split('\n').at(-1)).toBe('◇  Seed menu › Verify')
    expect(input.isRaw).toBe(true)
    expect(input.isPaused()).toBe(false)
  })

  it('ignores the letter of a disabled option; Enter confirms the highlighted row', async () => {
    const { input, session } = setup()
    const answer = session.menu({
      title: 'Seed menu',
      options: [...MENU],
    })
    await press(input, 'r')
    await press(input, '\r')
    expect(await answer).toBe('seed')
  })

  it('navigates with arrows, skipping disabled rows', async () => {
    const { input, session } = setup()
    const answer = session.menu({
      title: 'Pick',
      options: [...MENU],
    })
    await press(input, '\u001B[B')
    await press(input, '\r')
    expect(await answer).toBe('verify')
  })

  it('picks list rows by number', async () => {
    const { input, session, plain } = setup()
    const answer = session.menu({
      title: 'Restore which snapshot?',
      options: [
        { value: 'a', label: 'alpha' },
        { value: 'b', label: 'beta' },
      ],
      keys: 'numbers',
      escape: 'cancel',
    })
    await flush()
    expect(plain()).toContain('│  ○ 2  beta')
    expect(plain()).toContain('↑↓ Enter · number · Esc cancel')
    await press(input, '2')
    expect(await answer).toBe('b')
  })

  it('returns null on Esc and erases the frame without showing a choice', async () => {
    const { input, session, output } = setup()
    const answer = session.menu({
      title: 'Pick',
      options: [...MENU],
    })
    await flush()
    const before = output.text.length
    await escape(input)
    expect(await answer).toBeNull()
    const after = stripVTControlCharacters(output.text.slice(before))
    expect(after).not.toContain('Seed again')
    expect(after).not.toContain('›')
    expect(output.text.endsWith('\u001B[1A\r\u001B[2K')).toBe(true)
    expect(input.isRaw).toBe(true)
  })

  it('q picks an option named q instead of quitting', async () => {
    const picking = setup()
    const quit = picking.session.menu({
      title: 'Actions',
      options: [
        { value: 'e', label: 'Export' },
        { value: 'q', label: 'Quit' },
      ],
    })
    await press(picking.input, 'q')
    expect(await quit).toBe('q')
    expect(picking.onInterrupt).not.toHaveBeenCalled()
  })

  it('resolves null when the signal aborts, also for later prompts', async () => {
    const { session, controller, input } = setup()
    const answer = session.menu({
      title: 'Pick',
      options: [...MENU],
    })
    await flush()
    input.setRawMode(false)
    controller.abort()
    expect(await answer).toBeNull()
    // Shutdown: the terminal stays as the key handler left it.
    expect(input.isRaw).toBe(false)
    expect(await session.menu({
      title: 'Again',
      options: [...MENU],
    })).toBeNull()
  })

  it('windows a long list to the terminal height', async () => {
    const { input, session, plain } = setup()
    const options = Array.from({ length: 40 }, (_, index) => ({ value: `v${index}`, label: `row ${index}` }))
    const answer = session.menu({ title: 'Long', options, keys: 'numbers' })
    await flush()
    expect(plain()).toContain('│  …')
    expect(plain()).not.toContain('row 39')
    await escape(input)
    await answer
  })
})

describe('tui session: text, confirm (contract G)', () => {
  it('starts empty with the default as placeholder; Enter on empty keeps it', async () => {
    const { input, session, plain } = setup()
    const answer = session.text({ title: 'Export file', defaultValue: 'export-1.sql', hint: 'Enter keeps export-1.sql · Esc cancel' })
    await flush()
    expect(plain()).toContain('◆  Export file\n│  export-1.sql\n│  Enter keeps export-1.sql · Esc cancel\n└')
    await press(input, '\r')
    expect(await answer).toBe('export-1.sql')
    expect(plain().trimEnd().split('\n').at(-1)).toBe('◇  Export file › export-1.sql')
  })

  it('reads text and validates it', async () => {
    const { input, session, plain } = setup()
    const answer = session.text({
      title: 'File',
      hint: 'Esc cancel',
      validate: value => value.endsWith('.sql')
        ? undefined
        : 'must end in .sql',
    })
    await press(input, 'a.txt')
    await press(input, '\r')
    expect(plain()).toContain('must end in .sql')
    await press(input, '\u007F\u007F\u007Fsql')
    await press(input, '\r')
    expect(await answer).toBe('a.sql')
    expect(input.isRaw).toBe(true)
  })

  it('q is typed, not quit, in a text field; Esc cancels', async () => {
    const { input, session, onInterrupt, output } = setup()
    const answer = session.text({ title: 'Name', hint: 'Esc cancel' })
    await press(input, 'q')
    expect(onInterrupt).not.toHaveBeenCalled()
    const before = output.text.length
    await escape(input)
    expect(await answer).toBeNull()
    expect(stripVTControlCharacters(output.text.slice(before))).not.toContain('Name ›')
    const typed = session.text({ title: 'Name', hint: 'Esc cancel' })
    await press(input, 'q')
    await press(input, '\r')
    expect(await typed).toBe('q')
    expect(onInterrupt).not.toHaveBeenCalled()
  })

  it('confirms with y; Enter takes the default; facts and usage inside the frame', async () => {
    const { input, session, plain } = setup()
    const answer = session.confirm({
      title: 'Replace the database?',
      details: ['Connected clients are disconnected'],
      initialValue: false,
    })
    await flush()
    expect(plain()).toContain('◆  Replace the database?\n│  Connected clients are disconnected\n│  ○ Yes / ● No\n│  y/n · Enter = No · Esc cancel\n└')
    await press(input, 'y')
    expect(await answer).toBe(true)
    expect(plain().trimEnd().split('\n').at(-1)).toBe('◇  Replace the database? › Yes')

    const second = setup()
    const enter = second.session.confirm({ title: 'Start capture?', initialValue: true })
    await press(second.input, '\r')
    expect(await enter).toBe(true)
  })

  it('wraps a long title on the bar', async () => {
    const { input, session, plain } = setup({}, 30)
    const answer = session.text({ title: 'a message that is too long for thirty columns', hint: 'Esc cancel' })
    await flush()
    expect(plain()).toMatch(/◆ {2}a message that is too long\n│ {2}for thirty columns/)
    await escape(input)
    await answer
  })
})

describe('wrapWords', () => {
  it('wraps at word boundaries and splits words longer than a line', () => {
    expect(wrapWords('aa bb cc', 5)).toEqual(['aa bb', 'cc'])
    expect(wrapWords('x averylongword y', 5)).toEqual(['x', 'avery', 'longw', 'ord y'])
    expect(wrapWords('aa bb', undefined)).toEqual(['aa bb'])
  })

  it('measures terminal cells and never cuts inside a grapheme', () => {
    // Each ideograph takes two cells.
    expect(wrapWords('数据库 表', 6)).toEqual(['数据库', '表'])
    expect(wrapWords('数据库数据', 6)).toEqual(['数据库', '数据'])
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'
    expect(wrapWords(`ab${family}cd`, 3)).toEqual(['ab', `${family}c`, 'd'])
    expect(wrapWords('/数据/表格表格', 6)).toEqual(['/数据/', '表格表', '格'])
  })

  it('splits a long path after a slash so the file name stays whole', () => {
    expect(wrapWords('/srv/sidegres/example-project/data/samples/pg-ux/delta-20261209-094446.sql (605 B)', 65)).toEqual([
      '/srv/sidegres/example-project/data/samples/pg-ux/',
      'delta-20261209-094446.sql (605 B)',
    ])
  })

  it('measures a very long word a bounded number of times, not once per line', () => {
    const word = 'x'.repeat(100_000)
    measured.chars = 0
    const lines = wrapWords(word, 61)
    expect(lines.join('')).toBe(word)
    expect(lines.slice(0, -1).every(line => line.length === 61)).toBe(true)
    expect(measured.chars).toBeLessThan(word.length * 4)
  })
})

describe('tui session: guide (contract I)', () => {
  it('keeps one guide: answered rows follow each other, one bar before a block, never two', async () => {
    const { input, session, plain } = setup()
    const first = session.menu({
      title: 'Actions',
      options: [
        { value: 'e', label: 'Export' },
      ],
    })
    await press(input, 'e')
    await first
    const second = session.confirm({ title: 'Overwrite?', initialValue: false })
    await press(input, 'n')
    await second
    session.show({ status: 'neutral', title: 'Export cancelled', details: [] })
    session.show({ status: 'ok', title: 'Done', details: [] })
    expect(plain()).toContain('◇  Actions › Export\n')
    expect(plain()).toContain('◇  Overwrite? › No\n│\n◇  Export cancelled\n│\n✓  Done')
    expect(plain()).not.toMatch(/│\n│\n/)
  })

  it('ends at home with one footer and dedupes a second one with nothing in between', () => {
    const output = textSink()
    let printed = 0
    const guide = createGuide(output, () => printed)
    guide.spacer()
    output.write('✓  Done\n')
    guide.block()
    guide.end()
    guide.footer()
    expect(stripVTControlCharacters(output.text)).toBe('│\n✓  Done\n│\n└  Enter actions · h help · q quit\n')
    printed++
    guide.footer()
    expect(stripVTControlCharacters(output.text).endsWith('quit\n  Enter actions · h help · q quit\n')).toBe(true)
    guide.footer()
    expect(stripVTControlCharacters(output.text).match(/Enter actions/g)).toHaveLength(2)
  })

  it('starts deduped when the banner printed the footer', () => {
    const output = textSink()
    const guide = createGuide(output, () => 3, 3)
    guide.footer()
    expect(output.text).toBe('')
  })
})

describe('tui session: logs and result (contract D)', () => {
  it('holds logger output until result and renders the block in the guide column', () => {
    const { session, logger, logs, plain } = setup()
    logger.info('during')
    logger.warn('careful')
    expect(logs.text).toBe('')
    session.result({
      status: 'ok',
      title: 'Refreshed acme/data v1',
      durationMs: 2300,
      details: [
        { label: 'tables', value: '343' },
        { label: 'rows', value: '22,793' },
      ],
      hint: null,
    })
    expect(plain()).toContain('✓  Refreshed acme/data v1 in 2s\n│  tables  343\n│  rows    22,793\n│  1 warning in the log below')
    expect(plain()).toContain('── log (2 lines) ──')
    expect(logs.text).toContain('during')
    expect(logs.text).toContain('careful')
  })

  it('wraps long details, hints and titles under their indent at narrow widths', () => {
    const narrow = setup({}, 30)
    narrow.session.show({
      status: 'error',
      title: 'Capture failed: the schema differs',
      details: [
        { label: 'file', value: 'alpha beta gamma delta epsilon' },
      ],
      hint: 'seed again to verify on a fresh seed after the migrations',
    })
    const lines = narrow.plain().split('\n').filter(line => line !== '')
    expect(lines.every(line => line.length <= 30)).toBe(true)
    expect(lines).toContain('✗  Capture failed: the schema')
    expect(lines).toContain('│  differs')
    expect(lines).toContain('│  file  alpha beta gamma')
    expect(lines).toContain('│        delta epsilon')
  })

  it('renders an error block with hint and a neutral block', () => {
    const failed = setup()
    failed.session.result({
      status: 'error',
      title: 'Seed failed: boom',
      details: [
        { label: 'code', value: 'SEED_FAILED' },
      ],
      hint: 'run sidegres seed again',
    })
    expect(failed.plain()).toContain('✗  Seed failed: boom\n│  code  SEED_FAILED\n│  run sidegres seed again')
    expect(failed.plain()).not.toContain('── log')

    const neutral = setup()
    neutral.session.result({ status: 'neutral', title: 'Seed cancelled', details: [] })
    expect(neutral.plain()).toBe('│\n◇  Seed cancelled')
  })

  it('a shared guide leaves the held logs to its flow', () => {
    const { logger, logs, output, session: own } = setup()
    own.dispose()
    const shared = createGuide(output, () => logger.written)
    const release = logger.holdOutput()
    const session = createTuiSession({
      input: new FakeTty(),
      output,
      logger,
      signal: new AbortController().signal,
      onInterrupt: vi.fn(),
      guide: shared,
    })
    logger.info('held')
    session.result({ status: 'ok', title: 'Done', details: [] })
    expect(output.text).not.toContain('── log')
    expect(logs.text).toBe('')
    release()
    expect(logs.text).toContain('held')
  })

  it('flushes held logs on dispose, once, and stops listening for Ctrl+C', async () => {
    const { session, logger, logs, input, onInterrupt } = setup()
    logger.info('held')
    session.dispose()
    session.dispose()
    expect(logs.text.match(/held/g)).toHaveLength(1)
    await press(input, '\u0003')
    expect(onInterrupt).not.toHaveBeenCalled()
  })

  it('error rows stay in the guide', () => {
    const { session, plain } = setup()
    session.error(['bad value'])
    expect(plain()).toBe('│  bad value')
  })

  it('stops running phase views on dispose and leaves no spinner line', () => {
    vi.useFakeTimers()
    try {
      const { session, output } = setup()
      session.phases().progress('resolve')
      expect(vi.getTimerCount()).toBe(1)
      session.dispose()
      expect(vi.getTimerCount()).toBe(0)
      expect(output.text.endsWith('\r\u001B[2K')).toBe(true)
    }
    finally {
      vi.useRealTimers()
    }
  })
})

describe('tui session: phases', () => {
  it('runs with raw mode on and the input read, so keys typed meanwhile do not echo over the spinner', () => {
    const t = setup()
    t.input.setRawMode(false)
    t.input.pause()
    const view = t.session.phases()
    expect(t.input.isRaw).toBe(true)
    expect(t.input.isPaused()).toBe(false)
    view.stop(true)
  })
})
