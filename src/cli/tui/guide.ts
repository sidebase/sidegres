import type { KeyOutput } from '../ui/keys.ts'
import type { ResultBlock } from './result.ts'
import { stripVTControlCharacters, styleText } from 'node:util'
import { S_BAR, S_BAR_END } from '@clack/prompts'
import stringWidth from 'fast-string-width'
import { HOME_FOOTER } from '../ui/banner.ts'
import { escapeControl, formatDuration } from '../ui/format.ts'
import { fitWidth } from '../ui/info.ts'
import { wrapWords } from '../ui/wrap.ts'

export { HOME_FOOTER }

export const BAR = styleText('gray', S_BAR)

/** What every quit prints. */
export const QUIT_LINE = `${styleText('gray', '■')}  ${styleText('dim', 'Shutting down')}\n`

/**
 * What the guide printed last:
 * `row` an answered prompt (the next row follows without a spacer), `spacer` a lone `│`,
 * `block` guided lines, `other` anything else (held logs), `footer` the home footer.
 */
type Last = 'none' | 'row' | 'spacer' | 'block' | 'other' | 'footer'

/** The continuous `│` frame of a flow: spacers between blocks, the home footer at the end. */
export interface Guide {
  readonly open: boolean
  /** Before a block or prompt: opens the guide, or writes a `│` unless one is there (exactly one between blocks). */
  spacer: () => void
  /** An answered prompt collapsed to one row. */
  row: () => void
  /** Guided block lines were written. */
  block: () => void
  /** Unguided output (held logs) was written. */
  other: () => void
  /**
   * Ends the flow at home: `└  <footer>` when open, the plain footer otherwise. A flow that showed nothing (Esc out of a
   * menu) takes its opener back and leaves the footer above as it was. `quiet`: a new start screen follows right away; a
   * frame already broken by log lines gets no plain footer.
   */
  end: (options?: { quiet?: boolean }) => void
  /** A flow that left nothing on screen (erased prompts only) takes its `│` opener back; `true` when it did. */
  retract: () => boolean
  /** The state now, for `rewind`. */
  mark: () => GuideMark
  /** Since `mark` only one answered row and spacers stayed on screen (a submenu left with Esc): erase them and return to the mark. */
  rewind: (mark: GuideMark) => boolean
  /** Ends the flow without a footer (quit, shutdown). */
  close: () => void
  /** The home footer outside a flow; nothing when it is already the last output. */
  footer: () => void
  /** The start screen (it ends with the footer) was written. */
  screen: (text: string) => void
  /** The start screen without its closing `│` and footer, inside a flow (`l` in the launcher): the frame continues; `end()` closes it as the start screen. */
  screenBody: (text: string) => void
  /** The start screen is the last output. */
  readonly atScreen: boolean
  /** A flow's `└  footer` is the last output: the start screen can take it back and continue the frame. */
  readonly endsFrame: boolean
  /** Erases that `└  footer` line and the `│` above it (`endsFrame` must be true). */
  takeBackEnd: () => void
  /** The screen was cleared: the next block opens a new guide. */
  reset: () => void
}

export interface GuideMark {
  readonly open: boolean
  readonly last: Last
  readonly untouched: boolean
  readonly before: Last
  readonly spacers: number
  readonly rows: number
  readonly content: number
  readonly screenShown: boolean
  readonly beforeScreen: boolean
  readonly framedEnd: boolean
  readonly beforeFramedEnd: boolean
  readonly bodyOpen: boolean
}

/** `footerAt`: the footer was printed elsewhere (the banner) at this output count. */
export function createGuide(output: Pick<KeyOutput, 'write' | 'columns'>, printed: () => number = () => 0, footerAt?: number, screenAt?: number): Guide {
  let open = false
  const shownAt = screenAt ?? footerAt
  let last: Last = shownAt === undefined
    ? 'none'
    : 'footer'
  // Output count of other writers (the logger) when the footer was printed.
  let footerMark = shownAt ?? -1
  // The guide was opened and nothing stayed on screen since (erased prompts only); `before` was last then.
  let untouched = false
  let before: Last = 'none'
  // The last footer ended the start screen.
  let screenShown = screenAt !== undefined
  // The last footer is a flow's `└  footer` (not the plain one, not the start screen's).
  let framedEnd = false
  let beforeScreen = false
  let beforeFramedEnd = false
  // The open frame is a start screen body (`screenBody`) and nothing followed it.
  let bodyOpen = false
  // Lines on screen by kind, for `rewind`.
  let spacers = 0
  let rows = 0
  let content = 0

  function write(text: string, next: Last) {
    output.write(text)
    last = next
    untouched = false
    screenShown = false
    framedEnd = false
    bodyOpen = false
    if (next === 'spacer')
      spacers++
    else
      content++
  }

  function atFooter() {
    return last === 'footer' && footerMark === printed()
  }

  return {
    get open() {
      return open
    },
    get atScreen() {
      return screenShown && atFooter()
    },
    get endsFrame() {
      return framedEnd && !open && atFooter()
    },
    takeBackEnd() {
      // The `└  footer` (wrapped on a narrow terminal) and the `│` above it (end() always leaves one); the start screen brings its own `│`.
      const columns = output.columns
      const footerRows = columns === undefined || columns <= 0
        ? 1
        : Math.max(1, Math.ceil(stringWidth(`${S_BAR_END}  ${HOME_FOOTER}`) / columns))
      output.write(`\u001B[${footerRows + 1}A\r\u001B[J`)
      framedEnd = false
      last = 'block'
    },
    screen(text) {
      write(text, 'footer')
      open = false
      screenShown = true
      footerMark = printed()
    },
    screenBody(text) {
      write(text, 'block')
      open = true
      bodyOpen = true
    },
    spacer() {
      if (!open) {
        before = last
        beforeScreen = screenShown
        beforeFramedEnd = framedEnd
        open = true
        write(`${BAR}\n`, 'spacer')
        untouched = true
        return
      }
      if (last !== 'spacer')
        write(`${BAR}\n`, 'spacer')
    },
    row() {
      open = true
      last = 'row'
      untouched = false
      rows++
    },
    block() {
      open = true
      last = 'block'
      untouched = false
      content++
    },
    other() {
      last = 'other'
      untouched = false
      content++
    },
    mark() {
      return {
        open,
        last,
        untouched,
        before,
        spacers,
        rows,
        content,
        screenShown,
        beforeScreen,
        framedEnd,
        beforeFramedEnd,
        bodyOpen,
      }
    },
    rewind(mark) {
      if (content !== mark.content || rows - mark.rows > 1)
        return false
      const lines = spacers - mark.spacers + rows - mark.rows
      if (lines > 0)
        output.write(`\u001B[${lines}A\r\u001B[J`)
      ;({ open, last, untouched, before, spacers, rows, screenShown, beforeScreen, framedEnd, beforeFramedEnd, bodyOpen } = mark)
      return true
    },
    retract() {
      if (!open || !untouched || last !== 'spacer')
        return false
      output.write('\u001B[1A\r\u001B[2K')
      open = false
      last = before
      screenShown = beforeScreen
      framedEnd = beforeFramedEnd
      untouched = false
      spacers--
      return true
    },
    end(options = {}) {
      if (this.retract()) {
        this.footer()
        return
      }
      if (!open || last === 'other') {
        // After log lines the frame is already broken: the plain footer.
        open = false
        if (options.quiet !== true && (last !== 'footer' || footerMark !== printed())) {
          write(`  ${styleText('dim', HOME_FOOTER)}\n`, 'footer')
          footerMark = printed()
        }
        return
      }
      const body = bodyOpen
      this.spacer()
      open = false
      write(`${styleText('gray', S_BAR_END)}  ${styleText('dim', HOME_FOOTER)}\n`, 'footer')
      footerMark = printed()
      // A start screen body closed: the start screen again, not a flow's end.
      if (body)
        screenShown = true
      else
        framedEnd = true
    },
    close() {
      open = false
      last = 'other'
    },
    reset() {
      open = false
      last = 'none'
    },
    footer() {
      if (open)
        return
      if (atFooter())
        return
      write(`  ${styleText('dim', HOME_FOOTER)}\n`, 'footer')
      footerMark = printed()
    },
  }
}

function counted(count: number, noun: string) {
  return `${count} ${noun}${count === 1
    ? ''
    : 's'}`
}

/** `2 warnings, 1 error in the log below`: red with errors, else yellow. */
export function heldLogNote(warnings: number, errors: number) {
  const parts = [
    ...(warnings > 0
      ? [
          counted(warnings, 'warning'),
        ]
      : []),
    ...(errors > 0
      ? [
          counted(errors, 'error'),
        ]
      : []),
  ]
  if (parts.length === 0)
    return undefined
  return styleText(errors > 0
    ? 'red'
    : 'yellow', `${parts.join(', ')} in the log below`)
}

/**
 * After a resize, an in-place block (live info, the after log) is left where it is and the next draw starts below:
 * its head becomes `◇  title`, a `│` follows. On a terminal that reflows on resize (tmux, iTerm, kitty, VTE) rows are
 * counted rewrapped at `columns`, as clack does; on one that does not (xterm, `reflows: false`) each row stays one row.
 */
export function supersede(output: Pick<KeyOutput, 'write'>, rows: readonly string[], title: string, columns: number, reflows = true) {
  if (rows.length === 0)
    return
  const width = Math.max(1, columns)
  const heights = rows.map(row => reflows
    ? Math.max(1, Math.ceil(stringWidth(stripVTControlCharacters(row)) / width))
    : 1)
  const total = heights.reduce((sum, height) => sum + height, 0)
  const headRows = heights[0] ?? 1
  const head = `${styleText('gray', '◇')}  ${fitWidth(title, width - 3)}`
  const cleared = Array.from({ length: headRows }, (_, index) => `\u001B[2K${index === 0
    ? head
    : ''}`).join('\u001B[1B\r')
  output.write(`\u001B[${total}A\r${cleared}\u001B[${total - headRows + 1}B\r${BAR}\n`)
}

const SYMBOLS: Readonly<Record<ResultBlock['status'], string>> = {
  ok: styleText('green', '✓'),
  error: styleText('red', '✗'),
  neutral: styleText('gray', '◇'),
}

/** `│  ` + text, continuation lines the same, within `columns`. */
export function guidedLines(text: string, columns: number | undefined, indent = '') {
  const width = columns === undefined
    ? undefined
    : columns - 3 - indent.length
  return wrapWords(text, width).map(line => `${BAR}  ${indent}${line}`)
}

/** A result block as guide rows: status symbol in the guide column, details, hint and warnings below. */
export function renderBlock(block: ResultBlock, columns?: number): string {
  const duration = block.durationMs === undefined || block.durationMs === null
    ? ''
    : ` in ${formatDuration(block.durationMs)}`
  const [title = '', ...titleRest] = guidedLines(`${escapeControl(block.title)}${duration}`, columns)
  const lines = [
    `${SYMBOLS[block.status]}  ${title.slice(BAR.length + 2)}`,
    ...titleRest,
  ]
  // Labels can come from seed code (verify check ids): escaped and measured in cells.
  const labels = block.details.map(detail => escapeControl(detail.label))
  const width = Math.max(0, ...labels.map(label => stringWidth(label)))
  // Labels too wide for a column beside the values: each on its own row above its value.
  const stacked = columns !== undefined && width > columns / 2
  block.details.forEach((detail, index) => {
    const style = detail.style
    const paint = (text: string) => style === undefined
      ? text
      : styleText(style, text)
    const own = labels[index] ?? ''
    if (stacked && own !== '')
      lines.push(...guidedLines(own, columns).map(line => `${line.slice(0, BAR.length + 2)}${paint(line.slice(BAR.length + 2))}`))
    const label = stacked || width === 0
      ? ''
      : `${own}${' '.repeat(width - stringWidth(own))}${block.labelGap ?? '  '}`
    const indent = ' '.repeat(stacked
      ? 2
      : stringWidth(label))
    const [first = '', ...rest] = guidedLines(escapeControl(detail.value), detail.nowrap === true
      ? undefined
      : columns, indent)
    lines.push(
      `${BAR}  ${paint(`${label || indent}${first.slice(BAR.length + 2 + indent.length)}`)}`,
      ...rest.map(line => `${line.slice(0, BAR.length + 2)}${paint(line.slice(BAR.length + 2))}`),
    )
  })
  if (block.hint !== undefined && block.hint !== null && block.hint !== '')
    lines.push(...guidedLines(escapeControl(block.hint), columns).map(line => `${BAR}  ${styleText('dim', line.slice(BAR.length + 2))}`))
  const note = heldLogNote(block.heldWarnings ?? 0, block.heldErrors ?? 0)
  if (note !== undefined)
    lines.push(`${BAR}  ${note}`)
  return `${lines.join('\n')}\n`
}
