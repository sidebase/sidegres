import type { LogLevel } from '../config/index.ts'
import type { Clock, TimerHandle } from '../database/clock.ts'
import type { SidegresServer } from '../index.ts'
import type { TransferService } from '../transfer/index.ts'
import type { Shutdown } from './shutdown.ts'
import type { SeedActionService } from './tui/actions/context.ts'
import type { SnapshotActionContext, SnapshotActionTransfer } from './tui/actions/snapshot.ts'
import type { ResultBlock } from './tui/result.ts'
import type { TuiSession } from './tui/ui.ts'
import type { KeyHandler, KeyHandlerOptions, KeyHandlers, KeyInput, KeyOutput, ShortcutKey } from './ui/keys.ts'
import type { CliLogger, LogLine } from './ui/logger.ts'
import type { SeedMenuKey } from './ui/seedMenu.ts'
import { spawn } from 'node:child_process'
import process from 'node:process'
import { stripVTControlCharacters, styleText } from 'node:util'
import stringWidth from 'fast-string-width'
import { systemClock } from '../database/clock.ts'
import { runCapture } from './tui/actions/capture.ts'
import { isShutdown } from './tui/actions/context.ts'
import { runExport } from './tui/actions/export.ts'
import { helpEntries, LAUNCHER_TITLE, launcherOptions } from './tui/actions/launcher.ts'
import { recentLogBlock } from './tui/actions/recentLog.ts'
import { runSeedMenuRound } from './tui/actions/seedMenu.ts'
import { runSnapshotRestore, runSnapshotSave } from './tui/actions/snapshot.ts'
import { BAR, createGuide, QUIT_LINE } from './tui/guide.ts'
import { errorResultBlock, neutralResultBlock } from './tui/result.ts'
import { createTuiSession, heldLogSeparator } from './tui/ui.ts'
import { urlLines } from './ui/banner.ts'
import { trackCursorDepth } from './ui/cursorDepth.ts'
import { escapeControl } from './ui/format.ts'
import { createKeyHandler, defaultProcessHook, dropStalledInput } from './ui/keys.ts'
import { LOG_SECTION_MAX_ROWS, LOG_SECTION_MIN_ROWS, logEntryRows, logSectionRows } from './ui/logSection.ts'

const CLEAR_SCREEN = '\u001B[H\u001B[2J'
const CLEAR_SCROLLBACK = '\u001B[3J'
const LOG_REDRAW_MS = 100
const RESIZE_SETTLE_MS = 300
/** Without a log section: a new start screen after this much log quiet, at most once per CRAMPED_REPRINT_MIN_MS. */
const CRAMPED_QUIET_MS = 2000
const CRAMPED_REPRINT_MIN_MS = 10_000
// Like the logger's recent lines.
const MAX_UNDRAWN = 1000

/** `signal` aborts (kills) psql, e.g. when the server shuts down. */
export type PsqlRunner = (url: string, signal: AbortSignal) => Promise<'exited' | 'missing'>

/** Runs `psql <url>` on the inherited terminal. */
export const runPsql: PsqlRunner = (url, signal) => new Promise((resolve, reject) => {
  const child = spawn('psql', [url], { stdio: 'inherit', signal })
  child.once('error', (error) => {
    if ('code' in error && error.code === 'ENOENT') {
      resolve('missing')
    }
    else if (signal.aborted) {
      resolve('exited')
    }
    else {
      reject(error)
    }
  })
  child.once('exit', () => resolve('exited'))
})

export interface InteractiveOptions {
  server: Pick<SidegresServer, 'url' | 'shadowUrl' | 'status'> & {
    /** Enables `e`, `s` and `r`. */
    readonly transfer?: Pick<TransferService, 'export' | 'snapshotSave' | 'snapshotSelections' | 'snapshotRestore' | 'captureStatus' | 'captureStart' | 'captureStop'>
  }
  /** Enables `t`: the configured seed. Every call passes `confirm`/`prompt`, so the service never asks on its own. */
  seed?: SeedActionService
  logger: CliLogger
  /** `signal`: a shutdown requested elsewhere (SIGTERM) ends the live view like `q`. */
  shutdown: Pick<Shutdown, 'request' | 'ignoreInterrupts'> & Partial<Pick<Shutdown, 'signal'>>
  input: KeyInput
  output: KeyOutput
  /** Colours in the live view's log section (not with `NO_COLOR`). Default: on. */
  color?: boolean
  psql?: PsqlRunner
  now?: () => number
  /** Timers of the reprint after log lines on a home without a log section. Default: the system clock. */
  clock?: Clock
  /** Where `e` writes its export. Default: the process working directory. */
  cwd?: string
  onProcess?: KeyHandlerOptions['onProcess']
  /** The home footer was printed last (the banner) when the logger had written this many lines. */
  footerAt?: number
  /** The framed start screen with current values, ending with the footer (Esc at home, `l`); `after`: it continues a frame above. */
  startScreen?: (after: boolean) => Promise<StartScreen>
  /** The start screen was printed last when the logger had written this many lines. */
  screenAt?: number
  /** That start screen, as printed: its status rows refresh in place. */
  shownScreen?: StartScreen
  /** The current status rows, framed like the start screen's (live refresh). */
  statusRows?: () => Promise<readonly string[]>
  /** Without a start screen (plain banner on a short terminal): the banner `l` prints after clearing. */
  plainScreen?: () => Promise<string>
  /** Live status refresh interval. Default: 1000 ms. */
  refreshMs?: number
  suspendProcess?: KeyHandlerOptions['suspendProcess']
}

/** A rendered start screen: its text and, within it, the status rows right above the closing `│` and footer. */
export interface StartScreen {
  text: string
  status: readonly string[]
}

/** Whether `start` enables the shortcuts: both ends are TTYs with cursor control (flows redraw) and `--no-interactive` is not set. */
export function isInteractive(options: { interactive: boolean, stdinTty: boolean, stdoutTty: boolean, cursorControl: boolean }) {
  return options.interactive && options.stdinTty && options.stdoutTty && options.cursorControl
}

/** Flows move the cursor; only `TERM=dumb` cannot. */
export function keysCursorControl(term: string | undefined) {
  return term?.toLowerCase() !== 'dumb'
}

/** Why the shortcuts are off although asked for, or `undefined`. */
export function keysOffNote(options: { interactive: boolean, stdinTty: boolean, stdoutTty: boolean, cursorControl: boolean, term: string | undefined }) {
  return options.interactive && options.stdinTty && options.stdoutTty && !options.cursorControl
    ? `Interactive keys are off: TERM=${options.term ?? ''} has no cursor control`
    : undefined
}

type LogEntry = Pick<LogLine, 'level' | 'plain' | 'at'>

/** A step of a flow: runs inside the flow's exclusive input, with the shared guide. */
type Step = () => Promise<void>

/** The shortcuts; transfer keys (`e`, `s`, `c`, `r`) only when the server has a transfer service. */
export function startInteractive(options: InteractiveOptions): KeyHandler {
  const { server, logger, shutdown, color = true } = options
  // How far output went below the live view since it was last drawn: it may have scrolled off the screen.
  const depth = trackCursorDepth(options.output)
  const output = depth.output
  const psql = options.psql ?? runPsql
  const now = options.now ?? (() => Date.now())
  const clock = options.clock ?? systemClock
  const startLevel: LogLevel = logger.level
  const holder: { keys?: KeyHandler } = {}
  const children = new AbortController()
  const onProcess = options.onProcess ?? defaultProcessHook
  // One frame for the whole session: flows open it, the home footer ends it.
  const guide = createGuide(output, () => logger.written, options.footerAt, options.screenAt)
  let flowActive = false
  // A flow is over and its end runs (the start screen renders): no other start screen, no live view yet.
  let ending = false
  let quitting = false
  // Home is the live start screen: every flow ends in a fresh one.
  const homeIsLive = options.startScreen !== undefined

  let rendering = false

  // Live view: while the start screen is the very last output, its status rows and log section redraw in place.
  let liveTimer: ReturnType<typeof setInterval> | undefined
  let liveRows: readonly string[] = []
  let liveTail: readonly string[] = []
  // Terminal rows of the start screen above its status rows.
  let liveAbove = 0
  // What the redraw region (status, log section, `│`, footer) shows right now.
  let liveShown: readonly string[] = []
  let liveRefreshing = false
  // Bumped when a view stops: a status read from an older view never draws into a newer one.
  let liveGeneration = 0
  // A resize or a stop (Ctrl+Z) since the view printed: the terminal may have reflowed or scrolled it without a write.
  let resizedSinceView = false
  // Log lines captured into the view: rendered rows, and how many were dropped before them.
  let logRows: string[] = []
  let logEarlier = 0
  // Captured lines not on screen yet: a stopped view hands them to the next one, or they print below.
  let undrawn: LogEntry[] = []
  let refreshAgain = false
  let releaseCapture: (() => void) | undefined
  let drawTimer: ReturnType<typeof setTimeout> | undefined
  let lastDrawAt = 0
  let resizeTimer: ReturnType<typeof setTimeout> | undefined
  // Logs wait for the new view while a resize settles.
  let releaseResizeHold: (() => void) | undefined
  // A view without a log section: notices log lines printed below it.
  let releaseWatch: (() => void) | undefined
  let crampedTimer: TimerHandle | undefined
  let lastCrampedReprint = -Infinity
  /** Stops the view where it is; pending log rows are drawn first unless the terminal may have rewrapped it. */
  function stopLive(flush = true) {
    if (flush && drawTimer !== undefined && liveOk())
      draw(liveRows)
    clearInterval(liveTimer)
    liveTimer = undefined
    liveGeneration++
    releaseCapture?.()
    releaseCapture = undefined
    releaseWatch?.()
    releaseWatch = undefined
    crampedTimer?.cancel()
    crampedTimer = undefined
    clearTimeout(drawTimer)
    drawTimer = undefined
  }
  function startLive(screen: StartScreen) {
    stopLive(false)
    const lines = screen.text.replace(/\n$/, '').split('\n')
    liveRows = screen.status
    liveTail = lines.slice(-2)
    liveAbove = terminalRows(lines.slice(0, Math.max(0, lines.length - liveTail.length - liveRows.length)))
    liveShown = [
      ...liveRows,
      ...liveTail,
    ]
    depth.mark()
    resizedSinceView = false
    logRows = []
    logEarlier = 0
    for (const entry of undrawn)
      pushLogRows(entry)
  }
  /** The start screen is the last output: its status ticks and log lines go into its log section. */
  function goLive() {
    // Without status rows (a failed read) too: the timer retries, and the rows go in above the footer.
    if (options.statusRows === undefined || liveTimer !== undefined)
      return
    if (!guide.atScreen || stopped() || flowActive)
      return
    liveTimer = setInterval(() => void refreshLive(), options.refreshMs ?? 1000)
    liveTimer.unref?.()
    // Too short for a log section: log lines print below, and a new view follows them.
    if (!roomForLog()) {
      const pending = undrawn.length > 0
      printUndrawn()
      if (homeIsLive) {
        releaseWatch = logger.watch(onCrampedLine)
        // Printed below the view: a new one follows, as after later lines.
        if (pending)
          onCrampedLine()
      }
      return
    }
    releaseCapture = logger.capture(onLogLine)
    if (undrawn.length > 0)
      scheduleDraw()
  }
  // "Last output" is what the logger and the guide know of; writes that bypass both are not detected.
  function liveOk() {
    return liveTimer !== undefined && !stopped() && !flowActive && !ending && !rendering && guide.atScreen
  }
  /** Terminal rows the lines take: long rows may wrap. */
  function terminalRows(lines: readonly string[]) {
    const width = Math.max(1, output.columns ?? 80)
    return lines.reduce((sum, line) => sum + Math.max(1, Math.ceil(stringWidth(stripVTControlCharacters(line)) / width)), 0)
  }
  /** Log rows that fit below `status`: the whole view (plus `│`, the log header and the cursor row) stays on screen. */
  function logLimit(status: readonly string[], above = liveAbove, tail = terminalRows(liveTail)) {
    const rows = output.rows
    if (rows === undefined)
      return LOG_SECTION_MAX_ROWS
    return Math.min(LOG_SECTION_MAX_ROWS, rows - above - terminalRows(status) - tail - 3)
  }
  /** Whether `screen`, once printed, has room for a log section (`roomForLog` of the screen shown now). */
  function screenHasRoom(screen: StartScreen) {
    const lines = screen.text.replace(/\n$/, '').split('\n')
    const above = terminalRows(lines.slice(0, Math.max(0, lines.length - 2 - screen.status.length)))
    return options.statusRows !== undefined && screen.status.length > 0 && logLimit(screen.status, above, terminalRows(lines.slice(-2))) >= LOG_SECTION_MIN_ROWS
  }
  /** The redraw region is still on the screen below its top row: what went below it since did not scroll it there. */
  function viewIntact() {
    return !resizedSinceView && fitsBelowTop(terminalRows(liveShown) + depth.deepest)
  }
  /**
   * `rows` above the cursor (at the bottom) start below the top row. Redrawing from the top left corner is not safe:
   * there tmux moves the whole screen into the scrollback on erase.
   */
  function fitsBelowTop(rows: number) {
    return rows + 1 < (output.rows ?? Infinity)
  }
  function roomForLog() {
    return options.statusRows !== undefined && liveRows.length > 0 && logLimit(liveRows) >= LOG_SECTION_MIN_ROWS
  }
  function stopped() {
    return quitting || children.signal.aborted
  }

  // An exit without a quit (an uncaught error, `process.exit`): pending log rows still reach the screen.
  const unhookExit = onProcess('exit', () => {
    stopLive()
    printUndrawn()
    children.abort()
  })

  const sessions = new Set<TuiSession>()
  function openSession() {
    for (const session of sessions) {
      if (!session.active)
        sessions.delete(session)
    }
    const session = createTuiSession({
      input: options.input,
      output,
      logger,
      signal: children.signal,
      onInterrupt: quit,
      onSuspend: () => holder.keys?.suspend(),
      onContinue: listener => onProcess('SIGCONT', listener),
      guide,
    })
    sessions.add(session)
    return session
  }
  function sessionOwnsInput() {
    return [...sessions].some(session => session.active)
  }

  /** One session: the step's block is its result; nothing on shutdown. */
  async function inSession(operation: string, fn: (session: TuiSession) => Promise<ResultBlock | null>) {
    const session = openSession()
    try {
      const block = await fn(session)
      if (block !== null && !stopped())
        session.result(block)
    }
    catch (error) {
      if (!isShutdown(error, children.signal) && !stopped())
        session.result(errorResultBlock(error, operation))
    }
    finally {
      session.dispose()
    }
  }

  /** Held logs below a `── log ──` separator; returns whether any were written. */
  function flushHeld(release: () => void) {
    const separator = heldLogSeparator(logger.held.lines)
    if (separator !== '') {
      output.write(separator)
      guide.other()
    }
    release()
    return separator !== ''
  }

  /** Quit or shutdown during a flow: held logs, then the quit line last. */
  function endFlowQuitting(release: () => void, retracted: boolean) {
    printUndrawn()
    // A resize just before: its hold must not keep lines back past the quit line.
    clearTimeout(resizeTimer)
    endResizeHold()
    const flushed = flushHeld(release)
    if (quitting) {
      if (!retracted && !flushed)
        guide.spacer()
      output.write(QUIT_LINE)
    }
    guide.close()
  }

  /** Ends a flow: back home into a fresh live start screen (held logs feed its log section), or the quit line. */
  async function endFlow(release: () => void) {
    // Nothing stayed on screen (Esc out of a menu, a quit from one): no `│` left above.
    const retracted = guide.retract()
    if (stopped()) {
      endFlowQuitting(release, retracted)
      return
    }
    if (!homeIsLive) {
      flushHeld(release)
      guide.end()
      return
    }
    // No log section: held lines go above a new start screen, so it stays the last block; lines logged while it renders too.
    const noSection = !roomForLog()
    const heldAbove = noSection && logger.held.lines > 0
    // A start screen Esc left a menu on (or `l` in the launcher printed) is kept while it is still on the screen.
    const forced = heldAbove || !viewIntact()
    guide.end({ quiet: forced })
    if (forced || !guide.atScreen) {
      if (noSection)
        flushHeld(release)
      // The new screen may have more status rows (a connection came) and no room left: held lines go above it too.
      await printStartScreen({
        beforePrint: (screen) => {
          if (!noSection && logger.held.lines > 0 && !screenHasRoom(screen))
            flushHeld(release)
        },
      })
    }
    if (stopped()) {
      endFlowQuitting(release, true)
      return
    }
    goLive()
    if (releaseCapture !== undefined) {
      release()
      return
    }
    // No log section (too short, no status): held logs print below, as without a live view.
    if (flushHeld(release))
      guide.footer()
  }

  /** Contract C: a flow owns the input until it returns home. */
  async function runFlow(step: Step) {
    const keys = holder.keys
    if (keys === undefined || stopped())
      return
    await keys.exclusive(async () => {
      stopLive()
      flowActive = true
      ending = false
      const release = logger.holdOutput()
      try {
        await step()
      }
      finally {
        flowActive = false
        ending = true
        try {
          await endFlow(release)
        }
        finally {
          ending = false
        }
      }
    })
  }

  function quit(requestShutdown = true) {
    if (quitting)
      return
    // The view keeps its last rows: pending log rows are drawn once, then it stops.
    stopLive()
    quitting = true
    // Nothing below the quit line but warnings and errors (debug: the shutdown's own disconnect lines).
    if (logger.level === 'debug' || logger.level === 'info')
      logger.setLevel('warn')
    // Restore the terminal first: a second Ctrl+C is then a real SIGINT and forces the exit.
    holder.keys?.close()
    children.abort()
    // Inside a flow its end writes the line, once the prompt is gone.
    if (!flowActive && !ending) {
      printUndrawn()
      clearTimeout(resizeTimer)
      if (releaseResizeHold !== undefined)
        flushHeld(endResizeHold)
      output.write(QUIT_LINE)
    }
    if (requestShutdown)
      shutdown.request('quit requested', { silent: true })
  }

  function clearScreen() {
    output.write(CLEAR_SCREEN + CLEAR_SCROLLBACK)
    guide.reset()
  }

  /** The view is no longer the last output: stop it; at home with something else below, its undrawn lines follow that. */
  function abandonLive() {
    stopLive(false)
    if (!guide.atScreen && !flowActive && !ending && !rendering && !stopped())
      printUndrawn()
  }
  function pushLogRows(entry: LogEntry) {
    logRows.push(...logEntryRows(entry, output.columns ?? 80, color))
    const extra = logRows.length - LOG_SECTION_MAX_ROWS
    if (extra > 0) {
      logRows.splice(0, extra)
      logEarlier += extra
    }
  }
  function addLogLine(entry: LogEntry) {
    if (undrawn.length === MAX_UNDRAWN)
      undrawn.shift()
    undrawn.push(entry)
    pushLogRows(entry)
    scheduleDraw()
  }
  /** Captured lines that no view showed: below the output, like log lines without a live view. */
  function printUndrawn() {
    if (undrawn.length === 0)
      return
    const rows = undrawn.flatMap(entry => logEntryRows(entry, output.columns ?? 80, color))
    undrawn = []
    output.write(`${rows.join('\n')}\n`)
    guide.other()
  }
  // Never logs: the logger calls it while emitting.
  function onLogLine(line: LogLine) {
    addLogLine(line)
  }
  /**
   * A log line went below a view without a log section: a new view follows once the log is quiet, at most one per
   * CRAMPED_REPRINT_MIN_MS, so steady logging does not fill the scrollback with start screens.
   */
  function onCrampedLine() {
    clearInterval(liveTimer)
    liveTimer = undefined
    liveGeneration++
    crampedTimer?.cancel()
    const wait = Math.max(CRAMPED_QUIET_MS, lastCrampedReprint + CRAMPED_REPRINT_MIN_MS - clock.now())
    crampedTimer = clock.setTimeout(reprintAfterLog, wait)
    crampedTimer.unref()
  }
  function reprintAfterLog() {
    crampedTimer = undefined
    lastCrampedReprint = clock.now()
    releaseWatch?.()
    releaseWatch = undefined
    // A flow or a start screen on its way prints its own view.
    if (!homeIsLive || stopped() || flowActive || ending || rendering)
      return
    if (guide.atScreen && viewIntact())
      goLive()
    else
      printNewScreen()
  }
  /** At most one log redraw per 100 ms. */
  function scheduleDraw() {
    if (drawTimer !== undefined)
      return
    drawTimer = setTimeout(() => {
      drawTimer = undefined
      if (!liveOk()) {
        abandonLive()
        return
      }
      draw(liveRows)
    }, Math.max(0, lastDrawAt + LOG_REDRAW_MS - Date.now()))
    drawTimer.unref?.()
  }
  /**
   * The status rows that fit with the footer below the top row: the redraw region must stay on the screen, or the next
   * redraw cannot reach its top. The rest become one `… N more rows` row.
   */
  function fitStatus(status: readonly string[]) {
    const room = (output.rows ?? Infinity) - 2 - terminalRows(liveTail)
    if (terminalRows(status) <= room)
      return status
    const kept: string[] = []
    for (const row of status) {
      if (terminalRows([...kept, row]) > room - 1)
        break
      kept.push(row)
    }
    return [
      ...kept,
      `${BAR}  … ${status.length - kept.length} more rows`,
    ]
  }
  /** Redraws the region from the status rows down; nothing when it would look the same. */
  function draw(full: readonly string[]) {
    const status = fitStatus(full)
    const limit = logLimit(status)
    // Log lines go into the section only while it has room; they print below otherwise.
    if (limit < LOG_SECTION_MIN_ROWS) {
      releaseCapture?.()
      releaseCapture = undefined
      // The closed section's lines, and captured ones it cannot show: below the view, then a new start screen.
      if ((logRows.length > 0 || undrawn.length > 0) && !rendering) {
        // The rows drawn already; undrawn lines print once, after them.
        const pending = undrawn.reduce((sum, entry) => sum + logEntryRows(entry, output.columns ?? 80, color).length, 0)
        const shown = logRows.slice(0, Math.max(0, logRows.length - pending))
        stopLive(false)
        if (shown.length > 0) {
          output.write(`${shown.join('\n')}\n`)
          guide.other()
        }
        printUndrawn()
        printNewScreen()
        return
      }
      // No section any more: log lines print below, a new view follows them.
      if (homeIsLive && releaseWatch === undefined)
        releaseWatch = logger.watch(onCrampedLine)
    }
    else if (releaseCapture === undefined) {
      releaseWatch?.()
      releaseWatch = undefined
      releaseCapture = logger.capture(onLogLine)
    }
    const section = logSectionRows(logRows, logEarlier, limit, color, output.columns ?? 80)
    const next = [
      ...status,
      ...(section.length === 0
        ? []
        : [
            BAR,
            ...section.map(row => `${BAR}${row}`),
          ]),
      ...liveTail,
    ]
    const up = terminalRows(liveShown)
    if (next.join('\n') !== liveShown.join('\n')) {
      // Cursor-up clamps at the top of the screen: on a terminal too short for the block, leave it as it is.
      if (!fitsBelowTop(up))
        return
      output.write(`\u001B[${up}A\r\u001B[J${next.join('\n')}\n`)
      depth.mark()
      liveShown = next
      liveRows = status
      lastDrawAt = Date.now()
    }
    if (section.length > 0)
      undrawn = []
  }
  /** `changed`: the state changed (`d`); a read in flight may predate it, so it is read again. A tick skips a busy read. */
  async function refreshLive(changed = false) {
    const render = options.statusRows
    if (render === undefined)
      return
    if (liveRefreshing) {
      if (changed)
        refreshAgain = true
      return
    }
    if (!liveOk()) {
      abandonLive()
      return
    }
    liveRefreshing = true
    const generation = liveGeneration
    try {
      const next = await render()
      // Read for a view that has stopped since (a flow, a resize): the current view reads its own.
      if (generation !== liveGeneration)
        return
      // Anything written meanwhile (a log line, a flow, a key): the block stays as it is.
      if (!liveOk()) {
        abandonLive()
        return
      }
      // Stale when a newer read was asked for meanwhile.
      if (next.length > 0 && !refreshAgain)
        draw(next)
    }
    catch {}
    finally {
      liveRefreshing = false
      if (refreshAgain) {
        refreshAgain = false
        void refreshLive()
      }
    }
  }
  /** Contract A: the start screen inline; after a flow's `└  footer` it takes that line back and continues the frame. */
  async function printStartScreen(opts: { inFlow?: boolean, beforePrint?: (screen: StartScreen) => void } = {}) {
    const render = options.startScreen
    // Esc at home renders asynchronously: a flow (Enter) may have started meanwhile; its frame must not get the screen.
    const superseded = () => stopped() || (opts.inFlow !== true && flowActive)
    if (render === undefined) {
      guide.footer()
      return
    }
    try {
      let after = guide.endsFrame
      let text = await render(after)
      if (superseded())
        return
      if (opts.beforePrint !== undefined) {
        opts.beforePrint(text)
        // What it printed broke the frame above: the screen starts its own.
        if (after && !guide.endsFrame) {
          text = await render(false)
          after = false
          if (superseded())
            return
        }
      }
      if (after && !guide.endsFrame) {
        text = await render(false)
        if (superseded())
          return
      }
      else if (after) {
        guide.takeBackEnd()
      }
      if (opts.inFlow === true) {
        // `l` in the launcher: the launcher continues the frame below; leaving it closes the start screen again.
        guide.screenBody(`${text.text.replace(/\n$/, '').split('\n').slice(0, -2).join('\n')}\n`)
      }
      else {
        guide.screen(text.text)
      }
      startLive(text)
    }
    catch {
      if (!superseded())
        guide.footer()
    }
  }

  /** The plain banner on a cleared screen; it ends with the home footer. `inFlow`: the launcher's `l`. */
  async function showPlainScreen(render: () => Promise<string>, inFlow: boolean) {
    const superseded = () => stopped() || (!inFlow && flowActive)
    try {
      const text = await render()
      if (!superseded())
        guide.screen(text)
    }
    catch {
      if (!superseded())
        guide.footer()
    }
  }
  function printPlainScreen(render: () => Promise<string>) {
    rendering = true
    void showPlainScreen(render, false).finally(() => {
      rendering = false
    })
  }

  /**
   * A new start screen at home, live once printed. `release` ends a log hold after that; when the screen has no room for
   * a log section, the held lines print above it instead, so it stays the last output.
   */
  function printNewScreen(release?: () => void) {
    rendering = true
    void printStartScreen(release === undefined
      ? {}
      : {
          beforePrint: (screen) => {
            if (logger.held.lines > 0 && !screenHasRoom(screen))
              flushHeld(release)
          },
        }).finally(() => {
      rendering = false
      goLive()
      release?.()
    })
  }

  /** Esc at home: nothing while the start screen is the last output (it goes live if it is not yet). */
  function showStartScreen() {
    if (rendering || flowActive || ending)
      return
    if (guide.atScreen && viewIntact()) {
      goLive()
      return
    }
    printNewScreen()
  }

  const transfer = server.transfer
  const seed = options.seed
  const cwd = options.cwd ?? process.cwd()

  function snapshotContext(session: TuiSession, service: SnapshotActionTransfer): SnapshotActionContext {
    return {
      session,
      transfer: service,
      signal: children.signal,
      now,
    }
  }

  // Assigned below; the help and the launcher list what is registered.
  let handlers: KeyHandlers = {}
  let lastSeedKey: SeedMenuKey | undefined
  /** Seed menu rounds until Esc; Esc goes back to where it was opened from. */
  async function seedLoop(service: NonNullable<typeof seed>) {
    while (!stopped()) {
      const session = openSession()
      try {
        const { round, key } = await runSeedMenuRound(session, {
          service,
          status: async () => (await server.status()).seed ?? null,
          signal: children.signal,
          showAfterOutput: () => logger.level === 'debug',
          recordAfterLine: line => logger.remember({
            level: 'debug',
            plain: `after: ${escapeControl(line)}`,
            at: Date.now(),
          }),
        }, lastSeedKey)
        if (key !== undefined)
          lastSeedKey = key
        if (round !== 'again')
          return
      }
      finally {
        session.dispose()
      }
    }
  }

  /** Debug on, or back to the start level (info when that was debug); returns whether debug is on now. */
  function switchDebug() {
    const next: LogLevel = logger.level === 'debug'
      ? (startLevel === 'debug'
          ? 'info'
          : startLevel)
      : 'debug'
    logger.setLevel(next)
    return next === 'debug'
  }

  function toggleDebug() {
    return inSession('Debug logging', async () => ({ status: 'ok', title: `Debug logging ${switchDebug()
      ? 'on'
      : 'off'}`, details: [] }))
  }

  /** `d` on a live start screen: the status shows the new state and the log section says it; no block. */
  function toggleDebugInPlace() {
    if (releaseCapture === undefined || !liveOk())
      return false
    const notice = `debug logging ${switchDebug()
      ? 'on'
      : 'off'}`
    // Through the logger, so the recent log (`g`) has it; a level above info drops it there.
    if (logger.level === 'info' || logger.level === 'debug') {
      logger.info(notice)
    }
    else {
      addLogLine({
        level: 'info',
        plain: notice,
        at: now(),
      })
    }
    void refreshLive(true)
    return true
  }

  function showUrls() {
    return inSession('URLs', async () => neutralResultBlock('Connection URLs', urlLines(server).map(([label, value]) => ({ label, value, nowrap: true }))))
  }

  function showRecentLog() {
    return inSession('Log', async () => recentLogBlock(logger.recent()))
  }

  function showHelp() {
    return inSession('Help', async () => {
      const entries = helpEntries(handlers)
      const width = Math.max(...entries.map(entry => entry.label.length))
      return neutralResultBlock('Keys', entries.map(entry => ({ label: entry.key, value: `${entry.label.padEnd(width)}  ${entry.hint}` })))
    })
  }

  async function openPsql() {
    const keys = holder.keys
    if (keys === undefined)
      return
    guide.spacer()
    output.write(`${BAR}  ${styleText('dim', 'psql · exit it to come back')}\n`)
    guide.block()
    let result: 'exited' | 'missing'
    try {
      result = await keys.paused(async () => {
        const allowInterrupts = shutdown.ignoreInterrupts()
        try {
          return await psql(server.url, children.signal)
        }
        finally {
          allowInterrupts()
        }
      })
    }
    catch (error) {
      await inSession('psql', async () => errorResultBlock(error, 'psql'))
      return
    }
    await inSession('psql', async () => result === 'missing'
      ? {
          status: 'error',
          title: 'psql is not installed',
          details: [],
          hint: `connect with another client to ${server.url}`,
        }
      : neutralResultBlock('psql closed'))
  }

  const steps: Partial<Record<ShortcutKey, Step>> = {
    ...(transfer === undefined
      ? {}
      : {
          e: () => inSession('Export', session => runExport({
            session,
            transfer,
            signal: children.signal,
            cwd,
            now,
          })),
          s: () => inSession('Snapshot', session => runSnapshotSave(snapshotContext(session, transfer))),
          r: () => inSession('Restore', session => runSnapshotRestore(snapshotContext(session, transfer))),
          c: () => inSession('Capture', session => runCapture({
            session,
            transfer,
            signal: children.signal,
            cwd,
            now,
          })),
        }),
    ...(seed === undefined
      ? {}
      : {
          t: () => seedLoop(seed),
        }),
    d: toggleDebug,
    u: showUrls,
    g: showRecentLog,
    p: openPsql,
    h: showHelp,
  }

  let lastLauncherKey: ShortcutKey | undefined
  /** The launcher loops; an action returns to it, Esc goes home. */
  async function launcherLoop() {
    while (!stopped()) {
      const session = openSession()
      const mark = guide.mark()
      let key: ShortcutKey | null
      try {
        key = await session.menu({
          title: LAUNCHER_TITLE,
          options: launcherOptions(handlers),
          initialValue: lastLauncherKey,
        })
      }
      finally {
        session.dispose()
      }
      if (key === null || stopped()) {
        // Below a start screen body (`l`): back to it, so the flow end closes it as the start screen.
        if (key === null && !stopped())
          guide.rewind(mark)
        return
      }
      lastLauncherKey = key
      if (key === 'l') {
        clearScreen()
        if (options.startScreen === undefined && options.plainScreen !== undefined)
          await showPlainScreen(options.plainScreen, true)
        else
          await printStartScreen({ inFlow: true })
        continue
      }
      await steps[key]?.()
      // A submenu left with Esc showed nothing: its "◇  Actions › …" row goes too.
      if (!stopped())
        guide.rewind(mark)
    }
  }

  function flowKey(key: ShortcutKey): KeyHandlers {
    const step = steps[key]
    return step === undefined
      ? {}
      : {
          [key]: {
            run: () => runFlow(step),
          },
        }
  }

  handlers = {
    ...flowKey('e'),
    ...flowKey('s'),
    ...flowKey('r'),
    ...flowKey('c'),
    ...flowKey('t'),
    // In place on a live start screen; otherwise a result block, then the start screen in the new state.
    d: {
      run: async () => {
        if (toggleDebugInPlace())
          return
        await runFlow(toggleDebug)
        if (!homeIsLive)
          showStartScreen()
      },
    },
    ...flowKey('u'),
    ...flowKey('g'),
    l: {
      run: () => {
        // A start screen is on its way: clearing now would leave the screen blank.
        if (rendering || ending)
          return
        stopLive(false)
        clearScreen()
        if (options.startScreen === undefined && options.plainScreen !== undefined)
          printPlainScreen(options.plainScreen)
        else
          showStartScreen()
      },
    },
    ...flowKey('p'),
    ...flowKey('h'),
    q: {
      run: () => quit(),
    },
  }

  const keys = createKeyHandler({
    input: options.input,
    output,
    handlers,
    logger,
    onProcess,
    // Inline like everything else: no clear.
    onEscape: showStartScreen,
    onSuspend: () => onSuspend(),
    onResume: () => reprintAfterSettle(),
    onLauncher: () => runFlow(launcherLoop),
    ownsInput: sessionOwnsInput,
    // Not logger output: mark it, so the next home footer is not deduped away.
    onActionError: (message) => {
      // A live view with a log section (also the one a failed flow's end just printed): the message is one more log line.
      if (liveOk() && releaseCapture !== undefined) {
        logger.error(message)
        return
      }
      const fresh = guide.atScreen
      stopLive()
      output.write(`  ${message}\n`)
      guide.other()
      // Below the view now: home gets a new one, unless the flow's end printed it right before (no log section).
      if (!fresh && homeIsLive && !flowActive && !ending && !rendering && !stopped())
        printNewScreen()
    },
    ...(options.suspendProcess === undefined
      ? {}
      : { suspendProcess: options.suspendProcess }),
  })
  holder.keys = keys
  // The terminal may rewrap the view: it stays in the scrollback as it is, and a new one prints once the resize settles.
  function endResizeHold() {
    releaseResizeHold?.()
    releaseResizeHold = undefined
  }
  function reprintAfterResize() {
    resizeTimer = undefined
    if (!homeIsLive || stopped() || flowActive || ending) {
      endResizeHold()
      return
    }
    if (rendering) {
      resizeTimer = setTimeout(reprintAfterResize, RESIZE_SETTLE_MS)
      return
    }
    printNewScreen(endResizeHold)
  }
  /** Logs wait for a new view, printed once things settle. */
  function holdForReprint() {
    if (homeIsLive && releaseResizeHold === undefined)
      releaseResizeHold = logger.holdOutput()
    clearTimeout(resizeTimer)
  }
  const onResize = () => {
    resizedSinceView = true
    stopLive(false)
    holdForReprint()
    resizeTimer = setTimeout(reprintAfterResize, RESIZE_SETTLE_MS)
  }
  output.on?.('resize', onResize)
  // Ctrl+Z: the shell writes below the view while suspended; back in the foreground a new view prints, like after a resize.
  function onSuspend() {
    stopLive()
    holdForReprint()
  }
  // SIGCONT, or Ctrl+Z returning without a stop (no SIGCONT then): logs must not stay held.
  function reprintAfterSettle() {
    if (stopped())
      return
    resizedSinceView = true
    stopLive(false)
    holdForReprint()
    resizeTimer = setTimeout(reprintAfterResize, RESIZE_SETTLE_MS)
  }
  const unhookContinue = onProcess('SIGCONT', reprintAfterSettle)
  // A long statement blocked the event loop: keys typed meanwhile must not fire late.
  const undropStalled = dropStalledInput(options.input, {
    onDrop: () => logger.warn('Input ignored while the database was busy'),
  })
  // A shutdown from elsewhere (SIGTERM): the view stops like on `q`.
  const onShutdown = () => quit(false)
  shutdown.signal?.addEventListener('abort', onShutdown, { once: true })
  if (options.shownScreen !== undefined && options.screenAt !== undefined) {
    startLive(options.shownScreen)
    goLive()
  }
  return {
    paused: keys.paused,
    exclusive: keys.exclusive,
    suspend: keys.suspend,
    close() {
      stopLive(false)
      clearTimeout(resizeTimer)
      endResizeHold()
      output.off?.('resize', onResize)
      unhookContinue()
      undropStalled()
      shutdown.signal?.removeEventListener('abort', onShutdown)
      children.abort()
      unhookExit()
      keys.close()
    },
  }
}
