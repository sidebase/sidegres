import type { PsqlRunner, StartScreen } from '../../../src/cli/interactive.ts'
import type { StatusResult } from '../../../src/index.ts'
import type { SeedSummary } from '../../helpers/interactiveFakes.ts'
import { EventEmitter } from 'node:events'
import { stripVTControlCharacters } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isInteractive, keysCursorControl, keysOffNote, startInteractive } from '../../../src/cli/interactive.ts'
import { exportKeyFile } from '../../../src/cli/tui/actions/export.ts'
import { snapshotKeyName } from '../../../src/cli/tui/actions/snapshot.ts'
import { PASTE_TIMEOUT_MS } from '../../../src/cli/ui/keys.ts'
import { createCliLogger } from '../../../src/cli/ui/logger.ts'
import { SidegresError } from '../../../src/errors.ts'
import { defaultDeltaFile } from '../../../src/transfer/files.ts'
import { FakeClock } from '../../helpers/FakeClock.ts'
import { fakeProcess, FakeTty, flush, screen, textSink } from '../../helpers/fakeTty.ts'
import { fakeSeed, fakeTransfer, GENERATION, seedSummary, SHADOW, snapshot, statusResult, URL } from '../../helpers/interactiveFakes.ts'
import { createScenario, START } from '../../helpers/scenario.ts'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup()
  }
})

function setup(options: { level?: 'info' | 'debug' | 'silent', psql?: PsqlRunner, transfer?: ReturnType<typeof fakeTransfer>, status?: () => Promise<StatusResult>, columns?: number, rows?: number, realErrors?: boolean, seed?: ReturnType<typeof fakeSeed>, summary?: SeedSummary, footerAt?: number, startScreen?: (after: boolean) => Promise<string | StartScreen>, screenAt?: number, statusRows?: () => Promise<readonly string[]>, shownScreen?: StartScreen, suspendProcess?: () => void, plainScreen?: () => Promise<string>, clock?: FakeClock } = {}) {
  const input = new FakeTty()
  const events = new EventEmitter()
  const output = Object.assign(textSink(), {
    columns: options.columns,
    rows: options.rows ?? 24,
    on: (event: 'resize', listener: () => void) => events.on(event, listener),
    off: (event: 'resize', listener: () => void) => events.off(event, listener),
  })
  const logOutput = textSink()
  const logger = createCliLogger({
    level: options.level ?? 'info',
    tty: false,
    noColor: true,
    stdout: logOutput,
    stderr: logOutput,
  })
  const release = vi.fn()
  const terminate = new AbortController()
  const shutdown = {
    request: vi.fn(),
    ignoreInterrupts: vi.fn(() => release),
    signal: terminate.signal,
  }
  const psql = options.psql ?? vi.fn<PsqlRunner>(async () => 'exited')
  const proc = fakeProcess()
  const logError = vi.fn()
  if (options.realErrors !== true)
    logger.error = logError
  const keys = startInteractive({
    server: {
      url: URL,
      shadowUrl: SHADOW,
      status: options.status ?? (async () => ({ ...statusResult, seed: options.summary ?? (options.seed === undefined
        ? null
        : seedSummary()) })),
      ...(options.transfer === undefined
        ? {}
        : { transfer: options.transfer }),
    },
    ...(options.seed === undefined
      ? {}
      : { seed: options.seed }),
    logger,
    shutdown,
    input,
    output,
    psql,
    now: () => 0,
    cwd: '/work',
    onProcess: proc.hook,
    suspendProcess: options.suspendProcess ?? (() => {}),
    ...(options.footerAt === undefined
      ? {}
      : { footerAt: options.footerAt }),
    ...(options.startScreen === undefined
      ? {}
      : {
          startScreen: async (after: boolean) => {
            const screen = await options.startScreen?.(after) ?? ''
            return typeof screen === 'string'
              ? { text: screen, status: [] }
              : screen
          },
        }),
    ...(options.plainScreen === undefined
      ? {}
      : { plainScreen: options.plainScreen }),
    ...(options.clock === undefined
      ? {}
      : { clock: options.clock }),
    ...(options.statusRows === undefined
      ? {}
      : { statusRows: options.statusRows, refreshMs: 1000 }),
    ...(options.shownScreen === undefined
      ? {}
      : { shownScreen: options.shownScreen }),
    ...(options.screenAt === undefined
      ? {}
      : { screenAt: options.screenAt }),
  })
  cleanups.push(() => keys.close())
  return {
    input,
    output,
    events,
    logOutput,
    logger,
    shutdown,
    terminate,
    release,
    psql,
    proc,
    logError,
    keys,
    plain: () => stripVTControlCharacters(output.text),
    screen: () => screen(output.text),
    /** The flow ended: only the key handler (and the paste tracker) listen again (sessions and clack add their own listeners). */
    home: () => vi.waitFor(() => {
      expect(input.listenerCount('keypress')).toBe(2)
      expect(screen(output.text)).toMatch(/Enter actions · h help · q quit$/)
    }),
  }
}

const FOOTER = 'Enter actions · h help · q quit'

describe('interactive shortcuts', () => {
  it('is active only with both TTYs and without --no-interactive', () => {
    const on = {
      interactive: true,
      stdinTty: true,
      stdoutTty: true,
      cursorControl: true,
    }
    expect(isInteractive(on)).toBe(true)
    expect(isInteractive({ ...on, interactive: false })).toBe(false)
    expect(isInteractive({ ...on, stdinTty: false })).toBe(false)
    expect(isInteractive({ ...on, stdoutTty: false })).toBe(false)
    expect(isInteractive({ ...on, cursorControl: false })).toBe(false)
  })

  it('turns the keys off only for TERM=dumb', () => {
    expect(keysCursorControl('dumb')).toBe(false)
    expect(keysCursorControl('DUMB')).toBe(false)
    for (const term of [
      'xterm-256color',
      'linux',
      'vt100',
      'ansi',
      'cons25',
      '',
      undefined,
    ])
      expect(keysCursorControl(term)).toBe(true)
  })

  it('says why the keys are off on a terminal without cursor control, only then', () => {
    const on = {
      interactive: true,
      stdinTty: true,
      stdoutTty: true,
      cursorControl: true,
      term: 'xterm',
    }
    expect(keysOffNote(on)).toBeUndefined()
    expect(keysOffNote({ ...on, cursorControl: false, term: 'dumb' })).toBe('Interactive keys are off: TERM=dumb has no cursor control')
    expect(keysOffNote({ ...on, cursorControl: false, interactive: false })).toBeUndefined()
    expect(keysOffNote({ ...on, cursorControl: false, stdoutTty: false })).toBeUndefined()
  })

  it('h shows the help as a neutral block of the phase 2 keys, then one home footer', async () => {
    const t = setup()
    t.input.press('h')
    await t.home()
    expect(t.screen()).toMatch(/^│\n◇ {2}Keys\n/)
    expect(t.screen().match(/^│ {2}(\S+) /gm)?.map(line => line.slice(3).trim())).toEqual([
      'Enter',
      'd',
      'u',
      'g',
      'l',
      'p',
      'h',
      'q',
      'Esc',
    ])
    // One description per action: the launcher label and hint.
    expect(t.screen()).toMatch(/│ {2}d {6}Toggle debug logging {2}more log output, or back to normal/)
    expect(t.screen()).toMatch(/│ {2}Esc {4}Start screen, status +at home; in a menu or prompt: one level up/)
    expect(t.screen().endsWith(`└  ${FOOTER}`)).toBe(true)
  })

  it('g shows the recent log, then one home footer; empty, it says so', async () => {
    const empty = setup()
    empty.input.press('g')
    await empty.home()
    expect(empty.screen()).toBe(`│\n◇  Log · nothing logged yet\n│\n└  ${FOOTER}`)

    const t = setup()
    t.logger.info('first line')
    t.logger.warn('a warning')
    t.input.press('g')
    await t.home()
    expect(t.screen()).toMatch(/◇ {2}Log \(2 lines\)\n│ {2}\d\d:\d\d:\d\d info {2}first line\n│ {2}\d\d:\d\d:\d\d warn {2}a warning\n│\n└ {2}Enter[^\n]*$/)
  })

  it('g keeps the last 1000 lines; from the launcher the launcher reopens', async () => {
    const t = setup()
    for (let index = 0; index < 1005; index++)
      t.logger.info(`entry ${index}`)
    t.input.press('\r')
    await vi.waitFor(() => expect(t.screen()).toContain('◆  Actions'))
    t.input.press('g')
    await vi.waitFor(() => expect(t.screen()).toMatch(/◇ {2}Log \(1000 lines\)[\s\S]*◆ {2}Actions/))
    const rows = t.screen().split('\n').filter(row => /info {2}entry \d+$/.test(row))
    expect(rows).toHaveLength(1000)
    expect(rows[0]).toMatch(/entry 5$/)
    expect(rows.at(-1)).toMatch(/entry 1004$/)
  })

  it('u shows the URLs as a neutral block with plain URL rows, all three, never wrapped (a double-click copies one whole)', async () => {
    const t = setup({ columns: 40 })
    t.input.press('u')
    await t.home()
    expect(t.screen()).toBe([
      '│',
      '◇  Connection URLs',
      `│  DATABASE_URL         ${URL}`,
      `│  DIRECT_DATABASE_URL  ${URL}`,
      `│  SHADOW_DATABASE_URL  ${SHADOW}`,
      '│',
      `└  ${FOOTER}`,
    ].join('\n'))
  })

  it('l and Ctrl+L clear the screen, then print the home footer', async () => {
    for (const key of ['l', '\u000C']) {
      const t = setup()
      t.output.write('OLD OUTPUT\n')
      t.input.press(key)
      await flush()
      expect(t.output.text).toContain('\u001B[H\u001B[2J\u001B[3J')
      expect(t.screen()).toBe(`  ${FOOTER}`)
    }
  })

  it('with a start screen: Esc at home prints it inline with current values, not when it is already last', async () => {
    let port = 5432
    const startScreen = vi.fn(async (after: boolean) => `${after ? '│\n◇' : '┌'}  sidegres · port ${port}\n└  ${FOOTER}\n`)
    const t = setup({ startScreen, screenAt: 0, footerAt: 0 })
    t.output.write(`┌  sidegres · port 5432\n└  ${FOOTER}\n`)
    t.input.press('\u001B')
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(startScreen).not.toHaveBeenCalled()
    t.input.press('u')
    await t.home()
    port = 6543
    t.input.press('\u001B')
    // After a flow: its `└  footer` goes, the start screen continues the frame, one footer at the end.
    await vi.waitFor(() => expect(t.screen()).toMatch(/│ {2}SHADOW_DATABASE_URL[^\n]*\n│\n◇ {2}sidegres · port 6543\n└ {2}Enter actions · h help · q quit$/))
    expect(startScreen).toHaveBeenLastCalledWith(true)
    t.input.press('\u001B')
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(startScreen).toHaveBeenCalledOnce()
    expect(t.output.text).not.toContain('\u001B[2J')
    // Esc out of the launcher right after it: the start screen stays the last output.
    t.input.press('\r')
    await vi.waitFor(() => expect(t.screen()).toContain('◆  Actions'))
    t.input.press('\u001B')
    await t.home()
    expect(t.screen()).toMatch(/port 6543\n└ {2}Enter actions · h help · q quit$/)
    t.input.press('\u001B')
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(startScreen).toHaveBeenCalledOnce()
  })

  it('a bracketed paste at home runs nothing and never quits; in a menu it picks nothing; a text prompt takes it', async () => {
    const transfer = fakeTransfer()
    const t = setup({ transfer })
    t.input.press('\u001B[200~hq\u001B[201~')
    await flush()
    await flush()
    expect(t.shutdown.request).not.toHaveBeenCalled()
    expect(t.output.text).toBe('')
    t.input.press('\r')
    await vi.waitFor(() => expect(t.screen()).toContain('◆  Actions'))
    t.input.press('\u001B[200~eq\r\u001B[201~')
    await flush()
    await flush()
    expect(t.screen()).toMatch(/◆ {2}Actions[\s\S]*└$/)
    expect(t.shutdown.request).not.toHaveBeenCalled()
    t.input.press('e')
    await vi.waitFor(() => expect(t.plain()).toContain('Export file'))
    t.input.press('\u001B[200~pasted.sql\u001B[201~')
    await vi.waitFor(() => expect(t.plain()).toContain('pasted.sql'))
    t.input.press('\r')
    await vi.waitFor(() => expect(transfer.export).toHaveBeenCalledWith(expect.objectContaining({ file: '/work/pasted.sql' })))
  })

  it('a paste at home prints nothing per key: the first shortcut runs, the rest is ignored', async () => {
    const t = setup({
      transfer: fakeTransfer(),
    })
    t.input.press('clear; tmux clear-history -t %12; ~/x/run.sh')
    await vi.waitFor(() => expect(t.screen()).toContain('◆  Start capture?'))
    expect(t.output.text).not.toContain('BUSY')
    expect(t.screen().split('\n').filter(line => !/^[│◆└]/.test(line) && line !== '')).toEqual([])
  })

  it('d at home continues its frame with the start screen in the new state; from the launcher the launcher reopens', async () => {
    const t = setup({
      startScreen: async (after: boolean) => `${after ? '│\n◇' : '┌'}  sidegres\n│  settings  ${t.logger.level === 'debug'
        ? 'debug logging'
        : '-'}\n│\n└  ${FOOTER}\n`,
    })
    t.input.press('d')
    await vi.waitFor(() => expect(t.screen()).toBe(`│\n✓  Debug logging on\n│\n◇  sidegres\n│  settings  debug logging\n│\n└  ${FOOTER}`))
    t.input.press('\r')
    await vi.waitFor(() => expect(t.screen()).toContain('◆  Actions'))
    t.input.press('d')
    await vi.waitFor(() => expect(t.screen()).toMatch(/✓ {2}Debug logging off\n│\n◆ {2}Actions/))
  })

  it('with a start screen: a flow started while it renders gets nothing written into its frame', async () => {
    const pending = Promise.withResolvers<string>()
    const startScreen = vi.fn(async () => pending.promise)
    const t = setup({ startScreen })
    t.output.write('OLD OUTPUT\n')
    t.input.press('\u001B')
    await vi.waitFor(() => expect(startScreen).toHaveBeenCalledOnce())
    t.input.press('\r')
    await vi.waitFor(() => expect(t.screen()).toContain('◆  Actions'))
    pending.resolve(`┌  sidegres\n└  ${FOOTER}\n`)
    await flush()
    await flush()
    expect(t.output.text).not.toContain('sidegres')
    expect(t.screen()).toMatch(/◆ {2}Actions[\s\S]*└$/)
  })

  it('with a start screen: l clears, then prints it; in the launcher the launcher continues its frame, Esc closes it again', async () => {
    const startScreen = vi.fn(async (after: boolean) => `${after ? '│\n◇' : '┌'}  sidegres\n│  uptime 1s\n│\n└  ${FOOTER}\n`)
    const t = setup({ startScreen, screenAt: 0, footerAt: 0 })
    t.output.write('OLD OUTPUT\n')
    t.input.press('l')
    await vi.waitFor(() => expect(t.screen()).toBe(`┌  sidegres\n│  uptime 1s\n│\n└  ${FOOTER}`))
    t.input.press('\r')
    await vi.waitFor(() => expect(t.screen()).toContain('◆  Actions'))
    t.input.press('l')
    // No `└` between the start screen and the reopened launcher.
    await vi.waitFor(() => expect(t.screen()).toMatch(/^┌ {2}sidegres\n│ {2}uptime 1s\n│\n◆ {2}Actions/))
    t.input.press('\u001B')
    await t.home()
    expect(t.screen()).toBe(`┌  sidegres\n│  uptime 1s\n│\n└  ${FOOTER}`)
    // It is the start screen again: Esc does not print another.
    t.input.press('\u001B')
    await new Promise(resolve => setTimeout(resolve, 120))
    expect(startScreen).toHaveBeenCalledTimes(2)
  })

  it('plain banner: l clears and prints it again; Esc and flows keep the footer only', async () => {
    const plainScreen = vi.fn(async () => `sidegres 0.1.0\n  listening  127.0.0.1:5432\n  ${FOOTER}\n`)
    const t = setup({ plainScreen, footerAt: 0 })
    t.output.write('OLD OUTPUT\n')
    t.input.press('l')
    await vi.waitFor(() => expect(t.screen()).toBe(`sidegres 0.1.0\n  listening  127.0.0.1:5432\n  ${FOOTER}`))
    t.input.press('\u001B')
    await new Promise(resolve => setTimeout(resolve, 120))
    expect(t.screen()).toBe(`sidegres 0.1.0\n  listening  127.0.0.1:5432\n  ${FOOTER}`)
    expect(plainScreen).toHaveBeenCalledOnce()
  })

  it('plain banner: l in the launcher clears and prints it too, then the launcher reopens', async () => {
    const plainScreen = vi.fn(async () => `sidegres 0.1.0\n  listening  127.0.0.1:5432\n  ${FOOTER}\n`)
    const t = setup({ plainScreen, footerAt: 0 })
    t.output.write('OLD OUTPUT\n')
    t.input.press('\r')
    await vi.waitFor(() => expect(t.screen()).toContain('◆  Actions'))
    t.input.press('l')
    await vi.waitFor(() => expect(t.screen()).toMatch(/^sidegres 0\.1\.0\n {2}listening {2}127\.0\.0\.1:5432\n[\s\S]*◆ {2}Actions/))
    expect(plainScreen).toHaveBeenCalledOnce()
    t.input.press('\u001B')
    await t.home()
  })

  it('esc at home prints the footer inline, once, without clearing', async () => {
    const t = setup()
    t.output.write('OLD OUTPUT\n')
    t.input.press('\u001B')
    await vi.waitFor(() => expect(t.screen()).toBe(`OLD OUTPUT\n  ${FOOTER}`))
    t.input.press('\u001B')
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(t.screen()).toBe(`OLD OUTPUT\n  ${FOOTER}`)
    // Something printed in between: the footer is due again.
    t.logger.info('a log line')
    t.input.press('\u001B')
    await vi.waitFor(() => expect(t.screen().match(/Enter actions/g)).toHaveLength(2))
    expect(t.output.text).not.toContain('\u001B[2J')
  })

  it('d toggles debug logging with a result block, and back to the start level', async () => {
    const t = setup()
    t.input.press('d')
    await t.home()
    expect(t.logger.level).toBe('debug')
    expect(t.screen()).toContain('✓  Debug logging on\n│\n└  Enter actions')
    t.logger.debug('visible')
    t.input.press('d')
    await vi.waitFor(() => expect(t.screen()).toContain('✓  Debug logging off'))
    await t.home()
    expect(t.logger.level).toBe('info')
    t.logger.debug('hidden')
    expect(t.logOutput.text).toContain('visible')
    expect(t.logOutput.text).not.toContain('hidden')

    // From a debug start level it goes to info.
    const debug = setup({ level: 'debug' })
    debug.input.press('d')
    await debug.home()
    expect(debug.logger.level).toBe('info')
  })

  it('p runs psql outside raw mode with SIGINT ignored, then ends with psql closed', async () => {
    const seen: { raw?: boolean } = {}
    const holder: { input?: FakeTty } = {}
    const psql = vi.fn<PsqlRunner>(async () => {
      seen.raw = holder.input?.isRaw
      return 'exited'
    })
    const t = setup({ psql })
    holder.input = t.input
    t.input.press('p')
    await t.home()
    expect(t.release).toHaveBeenCalledOnce()
    expect(psql).toHaveBeenCalledWith(URL, expect.any(AbortSignal))
    expect(seen.raw).toBe(false)
    expect(t.shutdown.ignoreInterrupts).toHaveBeenCalledOnce()
    expect(t.input.isRaw).toBe(true)
    expect(t.screen()).toContain('◇  psql closed\n│\n└  Enter actions')
  })

  it('p without psql ends with an error block naming another client', async () => {
    const t = setup({
      psql: async () => 'missing',
    })
    t.input.press('p')
    await t.home()
    expect(t.screen()).toContain(`✗  psql is not installed\n│  connect with another client to ${URL}`)
  })

  it('p with a failing psql shows the error even in silent mode and re-enters raw mode', async () => {
    const t = setup({
      level: 'silent',
      psql: async () => {
        throw new Error('spawn EACCES')
      },
    })
    t.input.press('p')
    await t.home()
    expect(t.screen()).toContain('✗  psql failed: spawn EACCES')
    expect(t.release).toHaveBeenCalledOnce()
    expect(t.input.isRaw).toBe(true)
  })

  it('q and Ctrl+C print a styled line, restore the terminal and request shutdown silently', async () => {
    for (const key of ['q', '\u0003']) {
      const t = setup()
      t.input.press(key)
      await flush()
      expect(t.input.isRaw).toBe(false)
      expect(t.shutdown.request).toHaveBeenCalledWith('quit requested', { silent: true })
      expect(t.screen()).toBe('■  Shutting down')
    }
  })

  it('kills a running psql on process exit and on close', async () => {
    for (const end of ['exit', 'close'] as const) {
      const seen: { signal?: AbortSignal } = {}
      const psql = vi.fn<PsqlRunner>(async (_url, signal) => {
        seen.signal = signal
        return new Promise(resolve => signal.addEventListener('abort', () => resolve('exited')))
      })
      const { input, proc, keys } = setup({ psql })
      input.press('p')
      await vi.waitFor(() => expect(seen.signal).toBeDefined())
      expect(seen.signal?.aborted).toBe(false)
      if (end === 'exit') {
        proc.emit('exit')
      }
      else {
        keys.close()
      }
      expect(seen.signal?.aborted).toBe(true)
    }
  })

  it('s saves a snapshot named snap-<timestamp>', async () => {
    const transfer = fakeTransfer()
    const t = setup({ transfer })
    t.input.press('s')
    await vi.waitFor(() => expect(t.plain()).toContain('Snapshot name'))
    t.input.press('\r')
    await t.home()
    expect(t.screen()).toContain(`✓  Snapshot saved ${snapshotKeyName(0)}`)
    expect(t.screen().endsWith(`└  ${FOOTER}`)).toBe(true)
    expect(transfer.snapshotSave).toHaveBeenCalledWith(snapshotKeyName(0), {
      signal: expect.any(AbortSignal),
      onProgress: expect.any(Function),
    })
  })

  it('e exports to export-<timestamp>.sql; the result ends with one footer, no next-step line', async () => {
    const transfer = fakeTransfer()
    const t = setup({ transfer })
    t.input.press('e')
    await vi.waitFor(() => expect(t.plain()).toContain('Export file'))
    t.input.press('\r')
    await t.home()
    expect(transfer.export).toHaveBeenCalledWith({
      file: `/work/${exportKeyFile(0)}`,
      signal: expect.any(AbortSignal),
      onProgress: expect.any(Function),
    })
    expect(t.screen()).toMatch(/^│\n◇ {2}Export file › export-[\d-]+\.sql\n│\n✓ {2}Exported in 0s\n/)
    expect(t.screen().match(/Enter actions/g)).toHaveLength(1)
    expect(t.plain()).not.toContain('press Enter for actions')
  })

  it('esc in a prompt erases it and ends with a neutral cancelled line', async () => {
    const transfer = fakeTransfer()
    const t = setup({ transfer })
    t.input.press('e')
    await vi.waitFor(() => expect(t.plain()).toContain('Export file'))
    t.input.press('\u001B')
    await t.home()
    expect(t.screen()).toBe(`│\n◇  Export cancelled\n│\n└  ${FOOTER}`)
    expect(transfer.export).not.toHaveBeenCalled()
  })

  it('enter opens the launcher; a letter runs the action; the launcher reopens; Esc goes home', async () => {
    const transfer = fakeTransfer()
    const t = setup({ transfer })
    t.input.press('\r')
    await vi.waitFor(() => expect(t.screen()).toContain('◆  Actions'))
    expect(t.screen()).toContain('│  ● e  Export SQL')
    expect(t.screen()).toContain('│  ○ h  Help')
    expect(t.screen()).toContain('│  ↑↓ Enter · letter · Esc back')
    t.input.press('e')
    await vi.waitFor(() => expect(t.plain()).toContain('Export file'))
    t.input.press('\r')
    await vi.waitFor(() => expect(t.screen()).toMatch(/✓ {2}Exported[^\n]*\n(?:│[^\n]*\n)*│\n◆ {2}Actions/))
    expect(transfer.export).toHaveBeenCalledWith(expect.objectContaining({ file: `/work/${exportKeyFile(0)}` }))
    // The cursor stays on the last action.
    expect(t.screen()).toContain('│  ● e  Export SQL')
    t.input.press('\u001B')
    await t.home()
    expect(t.screen()).toMatch(/◇ {2}Actions › Export SQL\n│\n◇ {2}Export file › [^\n]+\n│\n✓ {2}Exported[^\n]*\n(?:│[^\n]*\n)*│\n└ {2}Enter actions · h help · q quit$/)
    // One continuous guide: no end mark between the action and the reopened launcher.
    expect(t.screen().match(/└/g)).toHaveLength(1)
  })

  it('enter in the launcher confirms the highlighted entry', async () => {
    const t = setup()
    t.input.press(' ')
    await vi.waitFor(() => expect(t.screen()).toContain('◆  Actions'))
    t.input.press('\u001B[B')
    await flush()
    t.input.press('\r')
    await vi.waitFor(() => expect(t.screen()).toContain('◇  Connection URLs'))
    t.input.press('\u001B')
    await t.home()
  })

  it('logs held during a menu print before the quit line; debug lines after the quit are dropped', async () => {
    const t = setup({ level: 'debug' })
    const order: string[] = []
    const screenWrite = t.output.write
    const logWrite = t.logOutput.write
    t.output.write = (chunk: string) => {
      order.push(chunk)
      return screenWrite(chunk)
    }
    t.logOutput.write = (chunk: string) => {
      order.push(chunk)
      return logWrite(chunk)
    }
    t.input.press('\r')
    await vi.waitFor(() => expect(t.screen()).toContain('◆  Actions'))
    t.logger.debug('held while the menu is open')
    t.input.press('q')
    await vi.waitFor(() => expect(t.screen()).toContain('■  Shutting down'))
    t.logger.debug('[#1] disconnected')
    const held = order.findIndex(chunk => chunk.includes('held while the menu is open'))
    const quitLine = order.findIndex(chunk => chunk.includes('Shutting down'))
    expect(held).toBeGreaterThanOrEqual(0)
    expect(held).toBeLessThan(quitLine)
    expect(order.join('')).not.toContain('disconnected')
  })

  it('ctrl+C quits from a menu during a paste whose end marker never comes; home takes keys again after the timeout', async () => {
    const t = setup({
      seed: fakeSeed(),
    })
    vi.useFakeTimers()
    try {
      t.input.press('\u001B[200~xy')
      await vi.advanceTimersByTimeAsync(PASTE_TIMEOUT_MS - 100)
      t.input.press('t')
      await vi.advanceTimersByTimeAsync(0)
      expect(t.screen()).not.toContain('Seed menu')
      await vi.advanceTimersByTimeAsync(PASTE_TIMEOUT_MS + 100)
    }
    finally {
      vi.useRealTimers()
    }
    t.input.press('t')
    await vi.waitFor(() => expect(t.screen()).toContain('◆  Seed menu'))
    t.input.press('\u001B[200~ab')
    await flush()
    t.input.press('\u0003')
    await vi.waitFor(() => expect(t.shutdown.request).toHaveBeenCalledWith('quit requested', { silent: true }))
  })

  it('esc out of the launcher or the seed menu right after the footer leaves it as it was', async () => {
    for (const open of ['\r', 't']) {
      const t = setup({
        seed: fakeSeed(),
        footerAt: 0,
      })
      t.output.write(`  ${FOOTER}\n`)
      t.input.press(open)
      await vi.waitFor(() => expect(t.screen()).toContain('◆'))
      t.input.press('\u001B')
      await t.home()
      expect(t.screen()).toBe(`  ${FOOTER}`)
    }
  })

  it('r picks a snapshot (latest preselected), confirms and restores it with its generation', async () => {
    const transfer = fakeTransfer([
      snapshot('old', '2026-01-01T00:00:00.000Z'),
      snapshot('new', '2026-02-01T00:00:00.000Z'),
    ])
    const t = setup({ transfer })
    t.input.press('r')
    await vi.waitFor(() => expect(t.plain()).toContain('Restore which snapshot?'))
    t.input.press('\r')
    await vi.waitFor(() => expect(t.plain()).toContain('Connected clients are disconnected'))
    t.input.press('y')
    await vi.waitFor(() => expect(t.screen()).toContain('✓  Snapshot restored new'))
    expect(transfer.snapshotRestore).toHaveBeenCalledWith('new', expect.objectContaining({
      expectedGeneration: GENERATION,
      onProgress: expect.any(Function),
    }))
  })

  it('r without snapshots ends with a neutral result', async () => {
    const t = setup({
      transfer: fakeTransfer([]),
    })
    t.input.press('r')
    await t.home()
    expect(t.screen()).toBe(`│\n◇  No snapshots to restore\n│\n└  ${FOOTER}`)
  })

  it('esc in the restore list restores nothing', async () => {
    const transfer = fakeTransfer([
      snapshot('new', '2026-02-01T00:00:00.000Z'),
    ])
    const t = setup({ transfer })
    t.input.press('r')
    await vi.waitFor(() => expect(t.plain()).toContain('Restore which snapshot?'))
    t.input.press('\u001B')
    await t.home()
    expect(t.screen()).toBe(`│\n◇  Restore cancelled\n│\n└  ${FOOTER}`)
    expect(transfer.snapshotRestore).not.toHaveBeenCalled()
  })

  it('reports a changed snapshot and restores with the new generation on the next try', async () => {
    const transfer = fakeTransfer([
      snapshot('new', '2026-02-01T00:00:00.000Z'),
    ])
    transfer.snapshotRestore.mockRejectedValueOnce(new SidegresError('SNAPSHOT_CHANGED', 'Snapshot new changed. Select it again before restoring.'))
    const t = setup({ transfer })
    t.input.press('r')
    await vi.waitFor(() => expect(t.plain()).toContain('Restore which snapshot?'))
    t.input.press('\r')
    await vi.waitFor(() => expect(t.plain()).toContain('Restore new?'))
    t.input.press('y')
    await vi.waitFor(() => expect(t.screen()).toContain('✗  Restore failed: Snapshot new changed. Select it again before restoring.'))
    await t.home()
    transfer.snapshotSelections.mockResolvedValueOnce([
      {
        snapshot: snapshot('new', '2026-03-01T00:00:00.000Z'),
        generation: '00000000-0000-4000-8000-000000000002',
      },
    ])
    t.input.press('r')
    await vi.waitFor(() => expect(t.plain().split('◆  Restore which snapshot?').length).toBeGreaterThanOrEqual(3))
    t.input.press('\r')
    await vi.waitFor(() => expect(t.plain().split('◆  Restore new?').length).toBeGreaterThanOrEqual(3))
    t.input.press('y')
    await vi.waitFor(() => expect(t.screen()).toContain('✓  Snapshot restored new'))
    expect(transfer.snapshotRestore).toHaveBeenLastCalledWith('new', expect.objectContaining({
      expectedGeneration: '00000000-0000-4000-8000-000000000002',
    }))
  })

  it('c starts a capture, then writes delta-<timestamp>.sql in the working directory', async () => {
    const transfer = fakeTransfer()
    const t = setup({ transfer })
    t.input.press('c')
    await vi.waitFor(() => expect(t.plain()).toContain('Start capture?'))
    t.input.press('y')
    await vi.waitFor(() => expect(t.screen()).toMatch(/✓ {2}Capture started at \d\d:\d\d:\d\d/))
    await t.home()
    expect(transfer.captureStart).toHaveBeenCalledTimes(1)
    t.input.press('c')
    await vi.waitFor(() => expect(t.plain()).toContain('◆  Capture is running'))
    t.input.press('w')
    await vi.waitFor(() => expect(t.plain()).toContain('◆  Delta file'))
    t.input.press('\r')
    await vi.waitFor(() => expect(t.screen()).toContain('public.item  +1 ~2 -0'))
    expect(transfer.captureStop).toHaveBeenCalledWith({
      file: `/work/${defaultDeltaFile(0)}`,
      expectedStartedAt: expect.any(String),
      signal: expect.any(AbortSignal),
      onProgress: expect.any(Function),
    })
  })

  it('lists transfer keys only with a transfer service', async () => {
    const without = setup()
    without.input.press('h')
    await without.home()
    expect(without.screen()).not.toMatch(/^│ {2}c /m)
    const withTransfer = setup({
      transfer: fakeTransfer(),
    })
    withTransfer.input.press('h')
    await withTransfer.home()
    expect(withTransfer.screen().match(/^│ {2}(\S+) /gm)?.map(line => line.slice(3).trim())).toEqual([
      'Enter',
      'e',
      's',
      'r',
      'c',
      'd',
      'u',
      'g',
      'l',
      'p',
      'h',
      'q',
      'Esc',
    ])
  })

  it('holds background logs during a flow and flushes them below it, before the footer', async () => {
    const transfer = fakeTransfer()
    const t = setup({ transfer })
    t.input.press('e')
    await vi.waitFor(() => expect(t.plain()).toContain('Export file'))
    t.logger.warn('background warning')
    expect(t.logOutput.text).not.toContain('background warning')
    t.input.press('\u001B')
    await t.home()
    expect(t.logOutput.text).toContain('background warning')
    expect(t.screen()).toBe(`│\n◇  Export cancelled\n│  1 warning in the log below\n── log (1 line) ──\n  ${FOOTER}`)
  })
})

describe('seed menu (t)', () => {
  const MENU = '◆  Seed menu'

  async function shown(t: ReturnType<typeof setup>, text: string, times = 1) {
    await vi.waitFor(() => expect(t.plain().split(text).length - 1).toBeGreaterThanOrEqual(times))
  }

  it('is listed only with a seed', async () => {
    const t = setup({
      seed: fakeSeed(),
    })
    t.input.press('h')
    await t.home()
    expect(t.screen()).toMatch(/│ {2}t {6}Seed menu +seed again, refresh, reset, undo, verify/)
  })

  it('opens the menu; Esc returns home with one footer, flushes held logs and re-enables the shortcuts', async () => {
    const seed = fakeSeed()
    const t = setup({ seed })
    t.input.press('t')
    await shown(t, MENU)
    expect(t.screen()).toContain('│  acme/app-testdata v1')
    t.logger.info('while the menu is open')
    expect(t.logOutput.text).not.toContain('while the menu is open')
    t.input.press('\u001B')
    await t.home()
    expect(t.logOutput.text).toContain('while the menu is open')
    expect(t.screen()).toBe(`── log (1 line) ──\n  ${FOOTER}`)
    expect(t.input.isRaw).toBe(true)
    t.input.press('u')
    await vi.waitFor(() => expect(t.screen()).toContain('Connection URLs'))
    expect(seed.run).not.toHaveBeenCalled()
  })

  it('runs an action, shows its result and reopens the menu', async () => {
    const seed = fakeSeed()
    const t = setup({ seed })
    t.input.press('t')
    await shown(t, MENU)
    t.input.press('v')
    await shown(t, '42/42 checks passed')
    await shown(t, MENU, 2)
    expect(seed.verify).toHaveBeenCalledOnce()
    t.input.press('\u001B')
    await t.home()
    expect(t.screen()).toMatch(/◇ {2}Seed menu › Verify\n│\n✓ {2}42\/42 checks passed[^\n]*\n(?:│[^\n]*\n)*│\n└ {2}Enter actions · h help · q quit$/)
  })

  it('from the launcher: Esc in the seed menu goes back to the launcher, Esc there home', async () => {
    const t = setup({
      seed: fakeSeed(),
    })
    t.input.press('\r')
    await shown(t, '◆  Actions')
    t.input.press('t')
    await shown(t, MENU)
    t.input.press('\u001B')
    // Nothing happened in the seed menu: its "◇  Actions › Seed menu" row goes, the launcher reopens in place.
    await vi.waitFor(() => expect(t.screen()).toMatch(/^│\n◆ {2}Actions/))
    expect(t.screen()).not.toContain('Seed menu ›')
    t.input.press('\u001B')
    await t.home()
    expect(t.screen()).toBe(`  ${FOOTER}`)
  })

  it('from the launcher: after an action in the seed menu its row stays', async () => {
    const t = setup({
      seed: fakeSeed(),
    })
    t.input.press('\r')
    await shown(t, '◆  Actions')
    t.input.press('t')
    await shown(t, MENU)
    t.input.press('v')
    await vi.waitFor(() => expect(t.screen().match(/◆ {2}Seed menu/g)).toHaveLength(1))
    await vi.waitFor(() => expect(t.screen()).toMatch(/◇ {2}Actions › Seed menu\n│\n◇ {2}Seed menu › Verify/))
  })

  it('runs no other shortcut while the menu is open', async () => {
    const transfer = fakeTransfer()
    const t = setup({
      seed: fakeSeed(),
      transfer,
    })
    t.input.press('t')
    await shown(t, MENU)
    // The shortcut listener is detached: `e` is no option here, nothing else runs.
    t.input.press('e')
    await flush()
    expect(transfer.export).not.toHaveBeenCalled()
    t.input.press('\u001B')
    await t.home()
  })

  it('quits on Ctrl+C inside the menu through the normal shutdown', async () => {
    const t = setup({
      seed: fakeSeed(),
    })
    t.input.press('t')
    await shown(t, MENU)
    t.input.press('\u0003')
    await vi.waitFor(() => expect(t.shutdown.request).toHaveBeenCalledWith('quit requested', { silent: true }))
    expect(t.input.isRaw).toBe(false)
    // The menu is erased, with the one quit line and no "cancelled".
    await vi.waitFor(() => expect(t.screen()).toBe('■  Shutting down'))
  })
})

describe('start screen: live status', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  function liveSetup(rows: () => readonly string[], options: { level?: 'info' | 'debug', rows?: number, columns?: number, screenAt?: number, realErrors?: boolean, suspendProcess?: () => void, clock?: FakeClock } = {}) {
    vi.useFakeTimers({
      toFake: ['setInterval', 'clearInterval'],
    })
    const frame = (status: readonly string[]) => `┌  sidegres\n│\n${status.map(row => `${row}\n`).join('')}│\n└  ${FOOTER}\n`
    const statusRows = vi.fn(async () => rows())
    const first = rows()
    const startScreen = vi.fn(async (after: boolean) => {
      const status = rows()
      return { text: `${after ? '│\n◇' : '┌'}${frame(status).slice(1)}`, status }
    })
    const t = setup({
      screenAt: 0,
      footerAt: 0,
      ...options,
      startScreen,
      statusRows,
      shownScreen: {
        text: frame(first),
        status: first,
      },
    })
    t.output.write(frame(first))
    return { t, statusRows, startScreen }
  }

  it('redraws only its status rows in place every second, also when their count changes', async () => {
    let rows: readonly string[] = ['│  uptime       1s', '│  connections  0']
    const { t } = liveSetup(() => rows)
    rows = ['│  uptime       2s', '│  connections  1', '│    #1  load-test  idle']
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.screen()).toBe(`┌  sidegres\n│\n│  uptime       2s\n│  connections  1\n│    #1  load-test  idle\n│\n└  ${FOOTER}`)
    rows = ['│  uptime       3s', '│  connections  0']
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.screen()).toBe(`┌  sidegres\n│\n│  uptime       3s\n│  connections  0\n│\n└  ${FOOTER}`)
    expect(t.output.text).not.toContain('\u001B[2J')
  })

  it('retries a failed first status read: the rows go in above the footer once one succeeds', async () => {
    let rows: readonly string[] = []
    const { t } = liveSetup(() => rows)
    rows = ['│  uptime       2s']
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.screen()).toBe(`┌  sidegres\n│\n│  uptime       2s\n│\n└  ${FOOTER}`)
  })

  it('a slow status read still lands: ticks meanwhile do not discard it', async () => {
    let rows: readonly string[] = ['│  uptime       1s']
    const { t, statusRows } = liveSetup(() => rows)
    const slow = Promise.withResolvers<readonly string[]>()
    statusRows.mockImplementationOnce(() => slow.promise)
    await vi.advanceTimersByTimeAsync(3000)
    expect(statusRows).toHaveBeenCalledTimes(1)
    slow.resolve(['│  uptime       4s'])
    await vi.advanceTimersByTimeAsync(0)
    expect(t.screen()).toBe(`┌  sidegres\n│\n│  uptime       4s\n│\n└  ${FOOTER}`)
    rows = ['│  uptime       5s']
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.screen()).toContain('uptime       5s')
  })

  it('shows log lines in its log section, in place; the status goes on; Esc prints nothing new', async () => {
    let rows: readonly string[] = ['│  uptime       1s']
    const { t, startScreen } = liveSetup(() => rows)
    t.logger.info('a log line')
    t.logger.warn('a warning\n  second line')
    await vi.waitFor(() => expect(t.screen()).toMatch(/^┌ {2}sidegres\n│\n│ {2}uptime {7}1s\n│\n│ {2}log\n│ {2}\d\d:\d\d:\d\d info {2}a log line\n│ {2}\d\d:\d\d:\d\d warn {2}a warning\n│ {19}second line\n│\n└ {2}Enter[^\n]*$/))
    rows = ['│  uptime       2s']
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.screen()).toMatch(/^┌ {2}sidegres\n│\n│ {2}uptime {7}2s\n│\n│ {2}log\n[\s\S]*second line\n│\n└ {2}Enter[^\n]*$/)
    expect(t.logOutput.text).toBe('')
    t.input.press('\u001B')
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(1000)
      expect(t.screen()).toMatch(/uptime {7}2s/)
    })
    expect(startScreen).not.toHaveBeenCalled()
  })

  it('keeps the last lines that fit, with `… N earlier`; debug lines too, nothing printed below', async () => {
    const { t } = liveSetup(() => ['│  uptime       1s'], { level: 'debug' })
    for (let index = 0; index < 20; index++)
      t.logger.debug(`[#1] ${index}ms SELECT ${index}`)
    await vi.waitFor(() => expect(t.screen()).toContain('SELECT 19'))
    const shown = t.screen().split('\n')
    // 24 rows: screen above (2) + status (1) + `│` + header + 15 + `│` + footer + cursor row.
    expect(shown.filter(line => /^│ {2}\d\d:\d\d:\d\d debug/.test(line))).toHaveLength(14)
    expect(shown).toContain('│  … 6 earlier · g full log')
    expect(shown.at(-1)).toBe(`└  ${FOOTER}`)
    expect(t.screen()).not.toContain('SELECT 5\n')
    expect(t.logOutput.text).toBe('')
  })

  it('throttles log redraws and writes nothing when nothing changed', async () => {
    const { t } = liveSetup(() => ['│  uptime       1s'])
    const before = t.output.chunks.length
    for (let index = 0; index < 50; index++)
      t.logger.info(`line ${index}`)
    await vi.waitFor(() => expect(t.screen()).toContain('line 49'))
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(t.output.chunks.length - before).toBe(1)
    const after = t.output.chunks.length
    await vi.advanceTimersByTimeAsync(3000)
    expect(t.output.chunks.length).toBe(after)
  })

  it('d toggles debug logging in place: a status row and a log row, no result block', async () => {
    const debugOn = {
      read: () => false,
    }
    const { t, startScreen } = liveSetup(() => [
      '│  uptime       1s',
      ...(debugOn.read()
        ? ['│  logging      debug']
        : []),
    ])
    debugOn.read = () => t.logger.level === 'debug'
    t.input.press('d')
    await vi.waitFor(() => expect(t.screen()).toMatch(/^┌ {2}sidegres\n│\n│ {2}uptime {7}1s\n│ {2}logging {6}debug\n│\n│ {2}log\n│ {2}\d\d:\d\d:\d\d info {2}debug logging on\n│\n└ {2}Enter[^\n]*$/))
    expect(t.logger.level).toBe('debug')
    t.logger.debug('[#1] 1ms SELECT 1')
    await vi.waitFor(() => expect(t.screen()).toContain('debug [#1] 1ms SELECT 1'))
    t.input.press('d')
    await vi.waitFor(() => expect(t.screen()).toMatch(/^┌ {2}sidegres\n│\n│ {2}uptime {7}1s\n│\n│ {2}log\n.*debug logging on\n.*SELECT 1\n.*info {2}debug logging off\n│\n└ {2}Enter[^\n]*$/))
    expect(t.logger.level).toBe('info')
    expect(t.output.text).not.toContain('Debug logging')
    expect(startScreen).not.toHaveBeenCalled()
    expect(t.logOutput.text).toBe('')
  })

  it('prints captured lines the closed log section could not show above a new start screen', async () => {
    let rows: readonly string[] = ['│  uptime       1s']
    const { t, startScreen } = liveSetup(() => rows, { rows: 14 })
    t.logger.info('drawn before the growth')
    t.logger.info('caught before the growth')
    rows = [
      '│  uptime       2s',
      '│  connections  6',
      ...Array.from({ length: 6 }, (_, index) => `│    #${index + 1}`),
    ]
    await vi.advanceTimersByTimeAsync(1000)
    await vi.waitFor(() => expect(startScreen).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(t.screen()).toMatch(/info {2}drawn before the growth\n.*info {2}caught before the growth\n┌ {2}sidegres\n/))
    expect(t.screen().split('\n').at(-1)).toBe(`└  ${FOOTER}`)
  })

  it('an empty log section closed by growing status rows: a log line after it gets a new start screen', async () => {
    let rows: readonly string[] = ['│  uptime       1s']
    const clock = new FakeClock()
    const { t, startScreen } = liveSetup(() => rows, { rows: 14, clock })
    rows = [
      '│  uptime       2s',
      '│  connections  6',
      ...Array.from({ length: 6 }, (_, index) => `│    #${index + 1}`),
    ]
    await vi.advanceTimersByTimeAsync(1000)
    expect(startScreen).not.toHaveBeenCalled()
    t.logger.info('after the growth')
    clock.advance(2000)
    await vi.waitFor(() => expect(startScreen).toHaveBeenCalledOnce())
  })

  it('prints a line still waiting for its draw once when the log section closes', async () => {
    let rows: readonly string[] = ['│  uptime       1s']
    const { t, startScreen } = liveSetup(() => rows, { rows: 14 })
    t.logger.info('drawn first')
    await vi.waitFor(() => expect(t.screen()).toContain('info  drawn first\n│\n└'))
    t.logger.info('still pending')
    rows = [
      '│  uptime       2s',
      '│  connections  6',
      ...Array.from({ length: 6 }, (_, index) => `│    #${index + 1}`),
    ]
    await vi.advanceTimersByTimeAsync(1000)
    await vi.waitFor(() => expect(startScreen).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(t.screen().split('\n').at(-1)).toBe(`└  ${FOOTER}`))
    expect(t.screen().split('still pending')).toHaveLength(2)
  })

  it('caps status rows that would outgrow the screen, and stays live', async () => {
    let rows: readonly string[] = ['│  uptime       1s']
    const { t } = liveSetup(() => rows, { rows: 16 })
    rows = [
      '│  uptime       2s',
      '│  connections  6',
      ...Array.from({ length: 12 }, (_, index) => `│    #${index + 1}`),
    ]
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.screen()).toMatch(/│ {4}#9\n│ {2}… 3 more rows\n│\n└[^\n]*$/)
    rows = ['│  uptime       3s']
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.screen()).toMatch(/┌ {2}sidegres\n│\n│ {2}uptime {7}3s\n│\n└[^\n]*$/)
  })

  it('takes log lines into its section again once the status shrinks back', async () => {
    let rows: readonly string[] = ['│  uptime       1s']
    const { t } = liveSetup(() => rows, { rows: 14 })
    rows = [
      '│  uptime       2s',
      '│  connections  4',
      '│    #1',
      '│    #2',
      '│    #3',
      '│    #4',
    ]
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.screen()).toContain('│    #4')
    rows = ['│  uptime       3s']
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.screen()).not.toContain('│    #4')
    t.logger.info('a later line')
    await vi.waitFor(() => expect(t.screen()).toMatch(/│ {2}uptime {7}3s\n│\n│ {2}log\n│ {2}\d\d:\d\d:\d\d info {2}a later line\n│\n└/))
    expect(t.logOutput.text).toBe('')
  })

  it('too short for a log section: a log line prints below, then a new start screen follows 2 s of quiet and stays live', async () => {
    let rows: readonly string[] = ['│  uptime       1s']
    const clock = new FakeClock()
    const short = liveSetup(() => rows, { rows: 9, clock })
    short.t.logger.info('a log line')
    expect(short.t.logOutput.text).toContain('a log line')
    clock.advance(1900)
    short.t.logger.info('a second line')
    clock.advance(1900)
    await new Promise(resolve => setTimeout(resolve, 400))
    expect(short.startScreen).not.toHaveBeenCalled()
    clock.advance(100)
    await vi.waitFor(() => expect(short.startScreen).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(short.t.screen()).toMatch(/┌ {2}sidegres\n│\n│ {2}uptime {7}1s\n│\n└[^\n]*$/))
    rows = ['│  uptime       2s']
    await vi.advanceTimersByTimeAsync(1000)
    expect(short.t.screen()).toMatch(/│ {2}uptime {7}2s\n│\n└[^\n]*$/)
  })

  it('too short for a log section: steady logging gets a new start screen at most every 10 s', async () => {
    const clock = new FakeClock()
    const short = liveSetup(() => ['│  uptime       1s'], { rows: 9, clock })
    short.t.logger.info('first')
    clock.advance(2000)
    await vi.waitFor(() => expect(short.startScreen).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(short.t.screen()).toMatch(/└[^\n]*$/))
    await vi.advanceTimersByTimeAsync(0)
    short.t.logger.info('second')
    clock.advance(2000)
    await new Promise(resolve => setTimeout(resolve, 400))
    expect(short.startScreen).toHaveBeenCalledOnce()
    clock.advance(7999)
    await new Promise(resolve => setTimeout(resolve, 400))
    expect(short.startScreen).toHaveBeenCalledOnce()
    // 10 s after the last reprint: the next one, below the lines since.
    clock.advance(1)
    await vi.waitFor(() => expect(short.startScreen).toHaveBeenCalledTimes(2))
  })

  it('counts a footer that wraps on a narrow terminal as its rows when budgeting the log section', async () => {
    // 11 rows: the footer string alone would leave 3 log rows; wrapped at 30 columns it leaves 2, too few for a section.
    const { t } = liveSetup(() => ['│  uptime       1s'], { rows: 11, columns: 30 })
    t.logger.info('a log line')
    expect(t.logOutput.text).toContain('a log line')
    expect(t.screen()).not.toContain('│  log')
  })

  it('too short for a log section: lines held during a resize print above the new start screen, which stays live', async () => {
    let rows: readonly string[] = ['│  uptime       1s']
    const { t, startScreen } = liveSetup(() => rows, { rows: 9 })
    t.events.emit('resize')
    t.logger.info('during the resize')
    await vi.waitFor(() => expect(startScreen).toHaveBeenCalledOnce(), { timeout: 2000 })
    await vi.waitFor(() => expect(t.logOutput.text).toContain('during the resize'))
    expect(t.screen()).toMatch(/── log \(1 line\) ──\n[\s\S]*┌ {2}sidegres\n│\n│ {2}uptime {7}1s\n│\n└[^\n]*$/)
    rows = ['│  uptime       2s']
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.screen()).toMatch(/┌ {2}sidegres\n│\n│ {2}uptime {7}2s\n│\n└[^\n]*$/)
  })

  it('a line still waiting for its draw when a resize leaves no room for a log section: a new start screen follows it, live', async () => {
    let rows: readonly string[] = ['│  uptime       1s']
    const clock = new FakeClock()
    const { t, startScreen } = liveSetup(() => rows, { rows: 14, clock })
    t.logger.info('drawn first')
    await vi.waitFor(() => expect(t.screen()).toContain('info  drawn first\n│\n└'))
    t.logger.info('still pending')
    t.output.rows = 9
    t.events.emit('resize')
    await vi.waitFor(() => expect(startScreen).toHaveBeenCalledOnce(), { timeout: 2000 })
    await vi.waitFor(() => expect(t.screen()).toMatch(/└[^\n]*\n[^\n]*still pending$/))
    clock.advance(2000)
    await vi.waitFor(() => expect(startScreen).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(t.screen()).toMatch(/still pending\n[\s\S]*┌ {2}sidegres\n│\n│ {2}uptime {7}1s\n│\n└[^\n]*$/))
    rows = ['│  uptime       2s']
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.screen()).toMatch(/│ {2}uptime {7}2s\n│\n└[^\n]*$/)
  })

  it('too short for a log section: lines held in a flow print above the new start screen, which stays last and live', async () => {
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
    const { handle: h, start } = createScenario({ columns: 80, rows: 20 })
    const keys = await start()
    cleanups.push(() => {
      keys.close()
      vi.useRealTimers()
    })
    await h.press('\r')
    await h.log('info', 'held in the launcher')
    await h.press('u')
    await h.press('\u001B')
    const rows = h.screen().split('\n')
    const head = rows.findLastIndex(row => row.startsWith('┌  sidegres'))
    expect(rows.findIndex(row => row.endsWith('held in the launcher'))).toBe(head - 1)
    expect(rows.slice(head).filter(row => row.includes('Enter actions'))).toEqual([`└  ${FOOTER}`])
    expect(rows.at(-1)).toBe(`└  ${FOOTER}`)
    await h.tick(1000)
    expect(h.screen()).toContain('uptime       1s')

    // Esc straight out of the launcher: the same.
    await h.press('\r')
    await h.log('info', 'held again')
    await h.press('\u001B')
    const again = h.screen().split('\n')
    const last = again.findLastIndex(row => row.startsWith('┌  sidegres'))
    expect(again.findIndex(row => row.endsWith('held again'))).toBe(last - 1)
    expect(again.slice(last).filter(row => row.includes('Enter actions'))).toEqual([`└  ${FOOTER}`])
    await h.tick(1000)
    expect(h.screen()).toContain('uptime       2s')
  })

  it('status rows added during an action leave no room for a log section: held lines go above the new start screen, which stays live', async () => {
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
    const { handle: h, start } = createScenario({ columns: 80, rows: 22 })
    const keys = await start()
    cleanups.push(() => {
      keys.close()
      vi.useRealTimers()
    })
    await h.press('\r')
    await h.connect('app-one')
    await h.connect('app-two')
    await h.log('info', 'held in the launcher')
    await h.press('u')
    await h.press('\u001B')
    const rows = h.screen().split('\n')
    const head = rows.findLastIndex(row => /^[┌◇] {2}sidegres/.test(row))
    expect(rows.slice(head).join('\n')).toContain('app-two')
    expect(rows.findIndex(row => row.endsWith('held in the launcher'))).toBe(head - 1)
    expect(rows.slice(head).filter(row => row.includes('Enter actions'))).toEqual([`└  ${FOOTER}`])
    expect(rows.at(-1)).toBe(`└  ${FOOTER}`)
    await h.tick(1000)
    expect(h.screen()).toContain('uptime       1s')
  })

  it('too short for a log section: lines logged while the new start screen renders print above it too', async () => {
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
    const { handle: h, start } = createScenario({ columns: 80, rows: 20 })
    const keys = await start()
    cleanups.push(() => {
      keys.close()
      vi.useRealTimers()
    })
    h.whileRendering(() => h.logger.info('while rendering'))
    await h.press('u')
    h.whileRendering(undefined)
    const rows = h.screen().split('\n')
    const head = rows.findLastIndex(row => /^[┌◇] {2}sidegres/.test(row))
    expect(head).toBeGreaterThan(0)
    expect(rows.findIndex(row => row.endsWith('while rendering'))).toBeGreaterThan(0)
    expect(rows.slice(head).filter(row => row.endsWith('while rendering'))).toEqual([])
    expect(rows.slice(head).filter(row => row.includes('Enter actions'))).toEqual([`└  ${FOOTER}`])
    expect(rows.at(-1)).toBe(`└  ${FOOTER}`)
  })

  it('a key that runs nothing does not stop it; Esc while it is live prints nothing', async () => {
    let rows: readonly string[] = ['│  uptime       1s']
    const { t, startScreen } = liveSetup(() => rows)
    t.input.press('x')
    t.input.press('\u001B')
    rows = ['│  uptime       2s']
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(1000)
      expect(t.screen()).toBe(`┌  sidegres\n│\n│  uptime       2s\n│\n└  ${FOOTER}`)
    })
    expect(startScreen).not.toHaveBeenCalled()
  })
  it('a resize leaves the old view and prints a new live one once it settles, without a key', async () => {
    let rows: readonly string[] = ['│  uptime       1s']
    const { t, startScreen } = liveSetup(() => rows)
    t.events.emit('resize')
    t.logger.info('during the resize')
    t.events.emit('resize')
    rows = ['│  uptime       2s']
    await vi.waitFor(() => expect(startScreen).toHaveBeenCalledOnce(), { timeout: 2000 })
    await vi.waitFor(() => expect(t.screen()).toMatch(/uptime {7}1s\n│\n└[^\n]*\n┌ {2}sidegres\n│\n│ {2}uptime {7}2s\n│\n│ {2}log\n│ {2}\d\d:\d\d:\d\d info {2}during the resize\n/))
    rows = ['│  uptime       3s']
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.screen()).toMatch(/uptime {7}1s[\s\S]*uptime {7}3s\n│\n│ {2}log\n.*during the resize\n│\n└[^\n]*$/)
    t.logger.info('into the new view')
    await vi.waitFor(() => expect(t.screen()).toMatch(/info {2}during the resize\n│ {2}\d\d:\d\d:\d\d info {2}into the new view\n│\n└[^\n]*$/))
    expect(t.logOutput.text).toBe('')
  })

  it('a key right after a log line: the line is drawn into the view before the flow starts', async () => {
    const { t } = liveSetup(() => ['│  uptime       1s'])
    t.logger.info('just before the key')
    t.input.press('h')
    await vi.waitFor(() => expect(t.screen()).toContain('◇  Keys'))
    expect(t.screen()).toMatch(/│ {2}log\n│ {2}\d\d:\d\d:\d\d info {2}just before the key\n│\n└ {2}Enter[^\n]*\n│\n◇ {2}Keys/)
    expect(t.logOutput.text).toBe('')
  })

  it('an error logged right before a shutdown from elsewhere is drawn; later lines print below the quit line', async () => {
    const { t } = liveSetup(() => ['│  uptime       1s'], { realErrors: true })
    t.logger.error('connection lost')
    t.terminate.abort()
    expect(t.screen()).toMatch(/error connection lost\n│\n└ {2}Enter[^\n]*\n■ {2}Shutting down$/)
    t.logger.error('Shutdown failed: boom')
    expect(t.logOutput.text).toContain('Shutdown failed: boom')
  })

  it('an exit without a quit still draws pending log rows', () => {
    const { t } = liveSetup(() => ['│  uptime       1s'], { realErrors: true })
    t.logger.error('fatal: something broke')
    t.proc.emit('exit')
    expect(t.screen()).toMatch(/error fatal: something broke\n│\n└ {2}Enter[^\n]*$/)
  })

  it('a line captured right before a resize goes into the next view', async () => {
    const { t, startScreen } = liveSetup(() => ['│  uptime       1s'])
    t.logger.info('right before the resize')
    t.events.emit('resize')
    await vi.waitFor(() => expect(startScreen).toHaveBeenCalledOnce(), { timeout: 2000 })
    await vi.waitFor(() => expect(t.screen()).toMatch(/└[^\n]*\n┌ {2}sidegres\n│\n│ {2}uptime {7}1s\n│\n│ {2}log\n│ {2}\d\d:\d\d:\d\d info {2}right before the resize\n│\n└[^\n]*$/))
    expect(t.logOutput.text).toBe('')
  })

  it('d logs its notice (the recent log has it) and a refresh in flight does not leave the status stale', async () => {
    const debugOn = {
      read: () => false,
    }
    const { t, statusRows } = liveSetup(() => [
      '│  uptime       1s',
      ...(debugOn.read()
        ? ['│  logging      debug']
        : []),
    ])
    debugOn.read = () => t.logger.level === 'debug'
    const pending = Promise.withResolvers<readonly string[]>()
    statusRows.mockImplementationOnce(async () => pending.promise)
    await vi.advanceTimersByTimeAsync(1000)
    t.input.press('d')
    await vi.waitFor(() => expect(t.screen()).toContain('info  debug logging on'))
    pending.resolve(['│  uptime       1s'])
    // No interval tick: only the re-read brings the new row.
    for (let index = 0; index < 5; index++)
      await flush()
    expect(t.screen()).toMatch(/uptime {7}1s\n│ {2}logging {6}debug\n/)
    expect(t.logger.recent().map(line => line.plain)).toContain('debug logging on')
  })

  it('ctrl+Z stops the view; back in the foreground one new live view prints with the lines logged meanwhile', async () => {
    let rows: readonly string[] = ['│  uptime       1s']
    const stopped = {
      write: (_text: string) => {},
    }
    const { t, startScreen } = liveSetup(() => rows, {
      // `process.kill(pid, 'SIGTSTP')` returns once the process runs again; the shell wrote meanwhile.
      suspendProcess: () => stopped.write('[1]+  Stopped    sidegres start\n'),
    })
    stopped.write = text => t.output.write(text)
    t.logger.info('before the stop')
    await vi.waitFor(() => expect(t.screen()).toContain('before the stop'))
    t.input.press('\u001A')
    await flush()
    t.logger.info('after the resume')
    rows = ['│  uptime       2s']
    t.proc.emit('SIGCONT')
    await vi.waitFor(() => expect(startScreen).toHaveBeenCalledOnce(), { timeout: 2000 })
    await vi.waitFor(() => expect(t.screen()).toMatch(/Stopped {4}sidegres start\n┌ {2}sidegres\n│\n│ {2}uptime {7}2s\n│\n│ {2}log\n│ {2}\d\d:\d\d:\d\d info {2}after the resume\n│\n└[^\n]*$/))
    await new Promise(resolve => setTimeout(resolve, 400))
    expect(startScreen).toHaveBeenCalledOnce()
    expect(t.logOutput.text).toBe('')
  })

  it('ctrl+Z without a stop (kill fails, or the signal is discarded): no SIGCONT, still a new live view, nothing held', async () => {
    const failing = liveSetup(() => ['│  uptime       1s'], {
      suspendProcess: () => {
        throw new Error('EPERM')
      },
    })
    failing.t.input.press('\u001A')
    await vi.waitFor(() => expect(failing.startScreen).toHaveBeenCalledOnce(), { timeout: 2000 })
    await vi.waitFor(() => expect(failing.t.screen()).toMatch(/warn {2}Cannot suspend: EPERM\n│\n└[^\n]*$/))
    failing.t.logger.info('still shown')
    await vi.waitFor(() => expect(failing.t.screen()).toContain('info  still shown'))

    const discarded = liveSetup(() => ['│  uptime       1s'])
    discarded.t.input.press('\u001A')
    await vi.waitFor(() => expect(discarded.startScreen).toHaveBeenCalledOnce(), { timeout: 2000 })
    discarded.t.logger.info('not held')
    await vi.waitFor(() => expect(discarded.t.screen()).toContain('info  not held'))
    expect(discarded.t.logOutput.text).toBe('')
  })

  it('ctrl+C quits while a flow end waits for the new start screen', async () => {
    const gate = Promise.withResolvers<void>()
    const { t, startScreen } = liveSetup(() => ['│  uptime       1s'])
    const render = startScreen.getMockImplementation()
    startScreen.mockImplementationOnce(async (after: boolean) => {
      await gate.promise
      return render === undefined
        ? { text: '', status: [] }
        : render(after)
    })
    t.input.press('u')
    await vi.waitFor(() => expect(startScreen).toHaveBeenCalledOnce())
    t.input.press('\u0003')
    await vi.waitFor(() => expect(t.shutdown.request).toHaveBeenCalledWith('quit requested', { silent: true }))
    gate.resolve()
  })

  it('ctrl+Z suspends while an action runs', async () => {
    const suspendProcess = vi.fn()
    const transfer = fakeTransfer()
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    transfer.captureStart.mockImplementationOnce(async () => {
      started.resolve()
      await gate.promise
      return { baseline: '@capture' as const, startedAt: '2026-11-27T10:00:00.000Z' }
    })
    const t = setup({ transfer, suspendProcess })
    t.input.press('c')
    await vi.waitFor(() => expect(t.plain()).toContain('Start capture?'))
    t.input.press('y')
    await started.promise
    t.input.press('\u001A')
    await vi.waitFor(() => expect(suspendProcess).toHaveBeenCalledOnce())
    gate.resolve()
    await vi.waitFor(() => expect(t.screen()).toMatch(/Capture started at/))
    await t.home()
    expect(t.shutdown.request).not.toHaveBeenCalled()
  })

  it('q in the launcher right after a resize: lines held meanwhile print before the quit line', async () => {
    const { t } = liveSetup(() => ['│  uptime       1s'])
    const order: string[] = []
    const screenWrite = t.output.write
    const logWrite = t.logOutput.write
    t.output.write = (chunk: string) => {
      order.push(chunk)
      return screenWrite(chunk)
    }
    t.logOutput.write = (chunk: string) => {
      order.push(chunk)
      return logWrite(chunk)
    }
    t.input.press('\r')
    await vi.waitFor(() => expect(t.screen()).toContain('◆  Actions'))
    t.events.emit('resize')
    t.logger.info('held around the resize')
    t.input.press('q')
    await vi.waitFor(() => expect(t.screen()).toContain('■  Shutting down'))
    const held = order.findIndex(chunk => chunk.includes('held around the resize'))
    const quitLine = order.findIndex(chunk => chunk.includes('Shutting down'))
    expect(held).toBeGreaterThanOrEqual(0)
    expect(held).toBeLessThan(quitLine)
  })

  it('a failing shortcut at a live view with a log section: the error is one more log line, no new view', async () => {
    const { t, startScreen } = liveSetup(() => ['│  uptime       1s'], { realErrors: true })
    t.logger.setLevel = () => {
      throw new Error('boom')
    }
    t.logger.info('before the failure')
    t.input.press('d')
    await vi.waitFor(() => expect(t.screen()).toMatch(/info {2}before the failure\n│ {2}\d\d:\d\d:\d\d error Shortcut failed: boom\n│\n└[^\n]*$/))
    expect(startScreen).not.toHaveBeenCalled()
    expect(t.logOutput.text).toBe('')
  })

  it('a flow that throws, without a log section: its end prints one start screen, the error follows it, no second one', async () => {
    const { t, startScreen } = liveSetup(() => ['│  uptime       1s'], { rows: 9, realErrors: true })
    const write = t.output.write
    // The result block cannot be written: the error leaves the flow.
    t.output.write = (chunk: string) => {
      if (chunk.includes('Connection URLs') || chunk.includes('✗'))
        throw new Error('boom')
      return write(chunk)
    }
    // From the launcher: its crumb stays, so the flow's end prints a new start screen.
    t.input.press('\r')
    await flush()
    t.input.press('u')
    await vi.waitFor(() => expect(t.screen()).toMatch(/└[^\n]*\n {2}Shortcut failed: boom$/))
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(startScreen).toHaveBeenCalledOnce()
    expect(t.screen()).toMatch(/ {2}Shortcut failed: boom$/)
  })

  it('l while a start screen renders is ignored: the screen does not go blank', async () => {
    const pending = Promise.withResolvers<string>()
    const startScreen = vi.fn(async () => pending.promise)
    const t = setup({ startScreen })
    t.output.write('OLD OUTPUT\n')
    t.input.press('\u001B')
    await vi.waitFor(() => expect(startScreen).toHaveBeenCalledOnce())
    t.input.press('l')
    await flush()
    pending.resolve(`┌  sidegres\n└  ${FOOTER}\n`)
    await vi.waitFor(() => expect(t.screen()).toBe(`OLD OUTPUT\n┌  sidegres\n└  ${FOOTER}`))
    expect(t.output.text).not.toContain('\u001B[2J')
  })

  it('keeps at most 1000 undrawn lines for the next view', async () => {
    const { t, startScreen } = liveSetup(() => ['│  uptime       1s'])
    for (let index = 0; index < 1200; index++)
      t.logger.info(`burst ${index}`)
    t.events.emit('resize')
    await vi.waitFor(() => expect(startScreen).toHaveBeenCalledOnce(), { timeout: 2000 })
    await vi.waitFor(() => expect(t.screen()).toMatch(/│ {2}… 986 earlier · g full log\n[\s\S]*burst 1199\n│\n└[^\n]*$/))
  })

  it('g on the live view: the log block, then the frame continues into a new live view', async () => {
    const { t } = liveSetup(() => ['│  uptime       1s'])
    t.logger.info('shown in the section')
    await vi.waitFor(() => expect(t.screen()).toContain('info  shown in the section'))
    t.input.press('g')
    await vi.waitFor(() => expect(t.screen()).toMatch(/└[^\n]*\n│\n◇ {2}Log \(1 line\)\n│ {2}\d\d:\d\d:\d\d info {2}shown in the section\n│\n◇ {2}sidegres\n│\n│ {2}uptime {7}1s\n│\n└[^\n]*$/))
  })

  it('takes no log lines when something was printed after the start screen', async () => {
    // The logger wrote a line between printing the screen and starting the shortcuts.
    const { t } = liveSetup(() => ['│  uptime       1s'], { screenAt: -1 })
    t.logger.info('printed after it')
    expect(t.logOutput.text).toContain('printed after it')
    expect(t.output.text).not.toContain('│  log')
  })

  it('l in the launcher, then Esc: the start screen is last again and its status goes on', async () => {
    let rows: readonly string[] = ['│  uptime       1s']
    const { t } = liveSetup(() => rows)
    t.input.press('\r')
    await vi.waitFor(() => expect(t.screen()).toContain('◆  Actions'))
    t.input.press('l')
    await vi.waitFor(() => expect(t.screen()).toMatch(/^┌ {2}sidegres[\s\S]*◆ {2}Actions/))
    t.input.press('\u001B')
    await t.home()
    rows = ['│  uptime       4s']
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.screen()).toBe(`┌  sidegres\n│\n│  uptime       4s\n│\n└  ${FOOTER}`)
  })

  it('does not redraw on a terminal too short for the status rows and the footer', async () => {
    let rows: readonly string[] = Array.from({ length: 23 }, (_, index) => `│  row ${index}`)
    const { t } = liveSetup(() => rows)
    rows = rows.map(row => `${row}!`)
    const before = t.output.text
    await vi.advanceTimersByTimeAsync(2000)
    expect(t.output.text).toBe(before)
  })

  it('a flow drops a status read that lands after it started, then ends in a new live view', async () => {
    let rows: readonly string[] = ['│  uptime       1s']
    const { t, statusRows } = liveSetup(() => rows)
    const pending = Promise.withResolvers<readonly string[]>()
    statusRows.mockImplementationOnce(async () => pending.promise)
    await vi.advanceTimersByTimeAsync(1000)
    t.input.press('h')
    await t.home()
    // The new view is live, with its own ticks waiting for the old read.
    await vi.advanceTimersByTimeAsync(1500)
    pending.resolve(['│  uptime       5s'])
    await vi.advanceTimersByTimeAsync(0)
    expect(t.screen()).not.toMatch(/uptime {7}5s/)
    rows = ['│  uptime       6s']
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.screen()).toMatch(/^┌ {2}sidegres\n│\n│ {2}uptime {7}1s\n│\n└ {2}Enter[^\n]*\n│\n◇ {2}Keys\n/)
    expect(t.screen()).not.toMatch(/uptime {7}5s/)
    expect(t.screen()).toMatch(/◇ {2}sidegres\n│\n│ {2}uptime {7}6s\n│\n└ {2}Enter[^\n]*$/)
  })

  it('every action ends in a live view: held logs go into its log section, no log block, one footer', async () => {
    let rows: readonly string[] = ['│  uptime       1s']
    const { t } = liveSetup(() => rows)
    t.input.press('\r')
    await vi.waitFor(() => expect(t.screen()).toContain('◆  Actions'))
    t.logger.info('held during the launcher')
    t.input.press('u')
    await vi.waitFor(() => expect(t.screen()).toMatch(/◇ {2}Connection URLs[\s\S]*◆ {2}Actions/))
    t.input.press('\u001B')
    await t.home()
    await vi.waitFor(() => expect(t.screen()).toMatch(/◇ {2}sidegres\n│\n│ {2}uptime {7}1s\n│\n│ {2}log\n│ {2}\d\d:\d\d:\d\d info {2}held during the launcher\n│\n└ {2}Enter[^\n]*$/))
    expect(t.output.text).not.toContain('── log')
    expect(t.logOutput.text).toBe('')
    expect(t.screen().match(/Enter actions/g)).toHaveLength(2)
    rows = ['│  uptime       2s']
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.screen()).toMatch(/◇ {2}sidegres\n│\n│ {2}uptime {7}2s\n/)

    t.input.press('h')
    await vi.waitFor(() => expect(t.screen()).toMatch(/◇ {2}Keys[\s\S]*◇ {2}sidegres\n│\n│ {2}uptime {7}2s\n│\n└ {2}Enter[^\n]*$/))
  })

  it('esc out of the launcher right on the live view leaves it live and prints nothing', async () => {
    let rows: readonly string[] = ['│  uptime       1s']
    const { t, startScreen } = liveSetup(() => rows)
    t.input.press('\r')
    await vi.waitFor(() => expect(t.screen()).toContain('◆  Actions'))
    t.input.press('\u001B')
    await t.home()
    expect(t.screen()).toBe(`┌  sidegres\n│\n│  uptime       1s\n│\n└  ${FOOTER}`)
    rows = ['│  uptime       2s']
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.screen()).toBe(`┌  sidegres\n│\n│  uptime       2s\n│\n└  ${FOOTER}`)
    t.logger.info('still captured')
    await vi.waitFor(() => expect(t.screen()).toContain('info  still captured'))
    expect(startScreen).not.toHaveBeenCalled()
  })

  it('p: the view stops, psql closed, then the live view continues the frame', async () => {
    const { t } = liveSetup(() => ['│  uptime       1s'])
    t.input.press('p')
    await vi.waitFor(() => expect(t.screen()).toMatch(/psql · exit it to come back\n│\n◇ {2}psql closed\n│\n◇ {2}sidegres\n│\n│ {2}uptime {7}1s\n│\n└ {2}Enter[^\n]*$/))
    expect(t.psql).toHaveBeenCalledOnce()
  })

  it('q at home: pending log rows are drawn once, then the quit line is last', async () => {
    const { t } = liveSetup(() => ['│  uptime       1s'])
    t.logger.info('just before the quit')
    t.input.press('q')
    await vi.waitFor(() => expect(t.shutdown.request).toHaveBeenCalledOnce())
    expect(t.screen()).toMatch(/│ {2}log\n│ {2}\d\d:\d\d:\d\d info {2}just before the quit\n│\n└ {2}Enter[^\n]*\n■ {2}Shutting down$/)
    t.logger.info('after the quit')
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(t.screen()).toMatch(/■ {2}Shutting down$/)
  })

  it('q in the launcher and a shutdown from elsewhere end with the quit line last', async () => {
    const { t } = liveSetup(() => ['│  uptime       1s'])
    t.input.press('\r')
    await vi.waitFor(() => expect(t.screen()).toContain('◆  Actions'))
    t.input.press('q')
    await vi.waitFor(() => expect(t.shutdown.request).toHaveBeenCalledWith('quit requested', { silent: true }))
    // Erased like every quit: no "◇  Actions › Quit", no frame left.
    await vi.waitFor(() => expect(t.screen()).toBe(`┌  sidegres\n│\n│  uptime       1s\n│\n└  ${FOOTER}\n■  Shutting down`))

    const other = liveSetup(() => ['│  uptime       1s'])
    other.t.logger.info('SIGTERM received, shutting down')
    other.t.terminate.abort()
    expect(other.t.screen()).toMatch(/info {2}SIGTERM received, shutting down\n│\n└ {2}Enter[^\n]*\n■ {2}Shutting down$/)
    expect(other.t.shutdown.request).not.toHaveBeenCalled()
  })
})
