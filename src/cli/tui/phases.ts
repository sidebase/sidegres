import type { Writable } from 'node:stream'
import type { Guide } from './guide.ts'
import { basename } from 'node:path'
import process from 'node:process'
import { styleText } from 'node:util'
import { S_STEP_ACTIVE, S_STEP_SUBMIT, unicode } from '@clack/prompts'
import stringWidth from 'fast-string-width'
import { escapeControl, formatDuration } from '../ui/format.ts'
import { fitWidth } from '../ui/info.ts'
import { progressLine } from '../ui/progress.ts'
import { BAR, supersede } from './guide.ts'

export interface PhaseView {
  /** Pauses the spinner line (e.g. for `ask`), resume() continues it. */
  pause: () => void
  resume: () => void
  /** For OperationOptions.progress. A phase after `after` closes its log as finished and resumes the spinner line. */
  progress: (phase: string, done?: number, total?: number, detail?: string) => void
  /** For SeedRunOptions.onAfterLine. */
  afterLine: (line: string) => void
  /** For SeedRunOptions.onAfterEnd: closes the log as finished with the service's duration. */
  afterEnd: (durationMs: number) => void
  /** Removes the spinner line (the result follows), or closes the open `after` log. Idempotent. */
  stop: (ok: boolean) => void
  /** After lines in the last drawn `after` block: fewer than kept on a short terminal. */
  readonly afterShown: number
}

export interface PhaseViewOptions {
  unicode?: boolean
  now?: () => number
  /** Shutdown: later after lines are dropped and the log closes without repeating itself. */
  signal?: AbortSignal
  guide?: Guide
  /** `false`: `after` stays a spinner phase (no after lines arrive, e.g. the startup seed). */
  afterLog?: boolean
  /** The terminal rewraps rows on resize. Default: `terminalReflows()`. */
  reflows?: boolean
}

/**
 * Terminals known to rewrap rows when narrowed (tmux, kitty, WezTerm, iTerm, Ghostty, VTE, VS Code, Apple Terminal,
 * Alacritty, Windows Terminal, Konsole, foot).
 * xterm and urxvt cut rows instead: erasing rows above the cursor there would erase real output.
 */
export function terminalReflows(env: NodeJS.ProcessEnv = process.env) {
  return env.TMUX !== undefined
    || env.KITTY_WINDOW_ID !== undefined
    || env.VTE_VERSION !== undefined
    || env.WEZTERM_PANE !== undefined
    || env.ALACRITTY_WINDOW_ID !== undefined
    || env.ALACRITTY_SOCKET !== undefined
    || env.WT_SESSION !== undefined
    || env.KONSOLE_VERSION !== undefined
    || (env.TERM ?? '').startsWith('foot')
    || [
      'iTerm.app',
      'WezTerm',
      'ghostty',
      'vscode',
      'Apple_Terminal',
    ].includes(env.TERM_PROGRAM ?? '')
}

const FRAMES = ['◒', '◐', '◓', '◑']
const ASCII_FRAMES = ['•', 'o', 'O', '0']
const INTERVAL_MS = 80
/** Rows of `after` output kept visible; the result says how many there were. */
export const AFTER_LIMIT = 8
const ERASE_LINE = '\r\u001B[2K'
/** Symbol, two spaces and a spare column: a wrapped line could not be erased with one `\r` + erase line. */
const LINE_RESERVE = 4

type Output = Writable & { columns?: number, rows?: number }

/** Resize events come in bursts while a window is dragged. */
const RESIZE_SETTLE_MS = 150

/** Absolute file paths in progress details are shown by their name (`Refreshing seed data refresh.sql`). */
function shortDetail(detail: string | undefined) {
  return detail !== undefined && /[/\\]/.test(detail)
    ? basename(detail)
    : detail
}

function capitalize(text: string) {
  return text.slice(0, 1).toUpperCase() + text.slice(1)
}

/** One spinner line fed by progress callbacks, then the `after` log redrawn in place. Writes only to `output`. */
export function createPhaseView(output: Output, options: PhaseViewOptions = {}): PhaseView {
  const frames = (options.unicode ?? unicode)
    ? FRAMES
    : ASCII_FRAMES
  const now = options.now ?? Date.now
  const guide = options.guide
  const reflows = options.reflows ?? terminalReflows()
  let text = 'Starting'
  // Width of the spinner line on screen; a narrower (reflowing) terminal wraps it.
  let drawnWidth = 0
  let frame = 0
  let timer: ReturnType<typeof setInterval> | null = null
  let started = false
  let paused = false
  let stopped = false
  let afterDone = false
  let after: { title: string, lines: string[], dropped: number, drawn: readonly string[], startedAt: number, elapsedS: number } | null = null
  // Resizing: the drawn log may be rewrapped; drawing waits until the size settles, then starts below (supersede: assumes a reflowing terminal).
  let resizing = false
  let settle: ReturnType<typeof setTimeout> | undefined

  function fit(line: string) {
    const columns = output.columns
    if (columns === undefined || columns <= LINE_RESERVE + 1)
      return line
    return fitWidth(line, columns - LINE_RESERVE + 1)
  }

  function draw() {
    const symbol = frames[frame % frames.length] ?? ''
    const line = fit(text)
    drawnWidth = stringWidth(`${symbol}  ${line}`)
    output.write(`${ERASE_LINE}${styleText('magenta', symbol)}  ${line}`)
  }

  /**
   * After narrowing, a reflowing terminal wraps the spinner line over several rows: erase the rows above too, then
   * redraw. Elsewhere the line was cut, not wrapped; erasing above would hit real output, so only the row is redrawn.
   */
  function redrawWrapped() {
    const rows = Math.ceil(drawnWidth / Math.max(1, output.columns ?? 80))
    if (rows > 1 && reflows)
      output.write(`${ERASE_LINE}${'\u001B[1A\u001B[2K'.repeat(rows - 1)}`)
    draw()
  }

  function start() {
    if (timer !== null || paused || stopped || after !== null) {
      return
    }
    if (!started) {
      started = true
      guide?.spacer()
    }
    draw()
    timer = setInterval(() => {
      frame++
      draw()
    }, INTERVAL_MS)
    timer.unref?.()
  }

  function halt() {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }

  /** Finished phases leave nothing behind: the spinner line goes. */
  function eraseLine() {
    halt()
    if (started && !paused)
      output.write(ERASE_LINE)
    started = false
  }

  let afterShown = 0
  function afterRows(head: string) {
    const current = after
    if (current === null)
      return []
    const columns = output.columns ?? 80
    // Head and the `…` row stay; the block never fills the whole screen (it could not be redrawn).
    const room = Math.max(1, (output.rows ?? 24) - 3)
    const shown = current.lines.slice(-room)
    afterShown = shown.length
    const dropped = current.dropped + current.lines.length - shown.length
    const rows = [head]
    if (dropped > 0) {
      rows.push(`${BAR}  ${styleText('dim', `… ${dropped} earlier ${dropped === 1
        ? 'line'
        : 'lines'}`)}`)
    }
    for (const line of shown)
      rows.push(`${BAR}  ${fitWidth(line, columns - 3)}`)
    return rows
  }

  function drawAfter(head: string) {
    const current = after
    if (current === null)
      return
    if (resizing)
      return
    const rows = afterRows(head)
    const up = current.drawn.length > 0
      ? `\u001B[${current.drawn.length}A\r\u001B[J`
      : ''
    output.write(`${up}${rows.join('\n')}\n`)
    current.drawn = rows
  }

  function leaveOld() {
    const current = after
    if (current === null)
      return
    supersede(output, current.drawn, current.title, output.columns ?? 80, reflows)
    current.drawn = []
  }

  function onResize() {
    if (after === null) {
      if (timer !== null)
        redrawWrapped()
      return
    }
    resizing = true
    clearTimeout(settle)
    settle = setTimeout(() => {
      resizing = false
      leaveOld()
      drawAfter(activeHead())
    }, RESIZE_SETTLE_MS)
    settle.unref?.()
  }
  output.on('resize', onResize)

  /** Pending resize work of the log ends with it; the listener stays for the spinner of later phases. */
  function settleResize() {
    clearTimeout(settle)
    if (resizing) {
      resizing = false
      leaveOld()
    }
  }

  function activeHead() {
    const elapsed = after === null || after.elapsedS <= 0
      ? ''
      : ` · ${formatDuration(after.elapsedS * 1000)}`
    return `${styleText('cyan', S_STEP_ACTIVE)}  ${fit(`${after?.title ?? ''}${elapsed}`)}`
  }

  function openAfter(command: string | undefined) {
    if (after !== null || afterDone || stopped) {
      return
    }
    eraseLine()
    guide?.spacer()
    after = {
      title: escapeControl(command === undefined
        ? 'after'
        : `after: ${command}`),
      lines: [],
      dropped: 0,
      drawn: [],
      startedAt: now(),
      elapsedS: 0,
    }
    drawAfter(activeHead())
  }

  function closeAfter(ok: boolean, durationMs?: number) {
    const current = after
    if (current === null) {
      return
    }
    afterDone = true
    settleResize()
    const seconds = formatDuration(durationMs ?? now() - current.startedAt)
    if (options.signal?.aborted === true) {
      // Shutdown output may have moved the cursor: no erasing, one line ends the block.
      output.write(`${styleText('red', '✗')}  after aborted\n`)
    }
    else {
      drawAfter(ok
        ? `${styleText('green', S_STEP_SUBMIT)}  after finished in ${seconds}`
        : `${styleText('red', '✗')}  after failed after ${seconds}`)
    }
    after = null
    guide?.block()
  }

  return {
    get afterShown() {
      return afterShown
    },
    pause() {
      if (paused || stopped) {
        return
      }
      if (timer !== null) {
        halt()
        output.write(ERASE_LINE)
      }
      paused = true
    },
    resume() {
      if (!paused) {
        return
      }
      paused = false
      start()
    },
    progress(phase, done, total, detail) {
      if (stopped) {
        return
      }
      if (phase === 'after' && options.afterLog !== false) {
        // `done` is set once the command runs (start or tick); before that the staged server starts.
        if (done !== undefined && after === null)
          openAfter(detail)
        // Ticks: elapsed seconds, in the heading while the command runs.
        if (after !== null && done !== undefined && done !== after.elapsedS) {
          after.elapsedS = done
          drawAfter(activeHead())
        }
        if (after !== null || afterDone)
          return
      }
      else if (after !== null) {
        // A later phase means `after` finished.
        closeAfter(true)
      }
      text = capitalize(escapeControl(progressLine({
        phase,
        done,
        total,
        detail: shortDetail(detail),
      }).trimStart()))
      if (timer === null) {
        start()
      }
      else {
        draw()
      }
    },
    afterLine(line) {
      if (stopped || afterDone || line.trim() === '' || options.signal?.aborted === true) {
        return
      }
      openAfter(undefined)
      const current = after
      if (current === null)
        return
      current.lines.push(escapeControl(line))
      if (current.lines.length > AFTER_LIMIT) {
        current.lines.shift()
        current.dropped++
      }
      drawAfter(activeHead())
    },
    afterEnd(durationMs) {
      if (!stopped)
        closeAfter(true, durationMs)
    },
    stop(ok) {
      if (stopped) {
        return
      }
      stopped = true
      output.off('resize', onResize)
      if (after === null) {
        eraseLine()
        return
      }
      closeAfter(ok)
    },
  }
}
