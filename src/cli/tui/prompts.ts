import type { Readable, Writable } from 'node:stream'
import { Interface } from 'node:readline'
import { stripVTControlCharacters, styleText } from 'node:util'
import { ConfirmPrompt, isCancel, SelectPrompt, settings, TextPrompt } from '@clack/core'
import { S_BAR, S_BAR_END, S_RADIO_ACTIVE, S_RADIO_INACTIVE, S_STEP_ACTIVE, S_STEP_SUBMIT } from '@clack/prompts'
import stringWidth from 'fast-string-width'
import { escapeControl } from '../ui/format.ts'
import { fitWidth } from '../ui/info.ts'
import { holdPaste } from '../ui/keys.ts'
import { wrapWords } from '../ui/wrap.ts'

export type QuitReason = 'interrupt' | 'quit'

/** Shared by every prompt; `output` is what clack writes to. */
export interface PromptIo {
  input: Readable
  output: Writable & { columns?: number, rows?: number }
  signal?: AbortSignal
  /** Ctrl+C anywhere (`interrupt`), `q` outside a text field (`quit`); runs after the frame is erased. */
  onQuit?: (reason: QuitReason) => void
  /** Ctrl+Z: suspends like on the home view; returns once back in the foreground, or when the process never stopped. */
  suspend?: () => void
  /** Subscribes to SIGCONT (back from a stop: the shell wrote below the prompt); returns the unsubscribe. */
  onContinue?: (listener: () => void) => () => void
}

/** Letters pick options only: no vim aliases moving the cursor. Global for clack in this process; only these prompts use it. */
for (const alias of ['h', 'j', 'k', 'l'])
  settings.aliases.delete(alias)

export interface MenuOption<V extends string> {
  value: V
  label: string
  hint?: string
  disabled?: boolean
  /** Picking it quits: the frame is erased like on Ctrl+C, then `onQuit` runs. */
  quits?: boolean
  /** The key that picks it; default: the first letter of `value` (`keys: 'letters'`) or its number. */
  key?: string
}

export interface MenuOptions<V extends string> {
  title: string
  /** Dim rows between the title and the options (e.g. the seed state). */
  header?: readonly string[]
  options: readonly MenuOption<V>[]
  initialValue?: V
  /** `numbers`: `1`–`9` pick the first nine rows. */
  keys?: 'letters' | 'numbers'
  /** Esc goes up a level (`back`) or cancels the action (`cancel`). */
  escape?: 'back' | 'cancel'
}

export interface TextOptions {
  title: string
  details?: readonly string[]
  /** Shown while empty and returned for an empty answer. */
  defaultValue?: string
  /** Shown while empty instead of `defaultValue`; an empty answer stays `''`. */
  placeholder?: string
  /** The hint row while the field is empty, e.g. `Enter keeps snap-… · Esc cancel`; once typed in: `Enter saves · Esc cancel`. */
  hint: string
  validate?: (value: string) => string | undefined
}

export interface ConfirmOptions {
  title: string
  /** The facts, as dim rows inside the frame. */
  details?: readonly string[]
  initialValue: boolean
}

const ERASE_BLANK_LINE = '\u001B[1A\r\u001B[2K'
const ACTIVE_BAR = styleText('cyan', S_BAR)

function columnsOf(io: PromptIo) {
  const columns = io.output.columns
  return columns === undefined || columns <= 10
    ? undefined
    : columns
}

/** Title rows: `◆  title`, wrapped continuation rows on the bar. */
function titleRows(symbol: string, title: string, columns: number | undefined) {
  const [first = '', ...rest] = wrapWords(title, columns === undefined
    ? undefined
    : columns - 3)
  return [
    `${symbol}  ${first}`,
    ...rest.map(line => `${ACTIVE_BAR}  ${line}`),
  ]
}

function dimRows(lines: readonly string[], columns: number | undefined) {
  return lines.flatMap(line => wrapWords(line, columns === undefined
    ? undefined
    : columns - 3)).map(line => `${ACTIVE_BAR}  ${styleText('dim', line)}`)
}

/** The collapsed answer: `◇  title › answer` on one row narrower than the terminal; a long title gives way to the answer. */
function answered(title: string, answer: string, columns: number | undefined) {
  const symbol = styleText('green', S_STEP_SUBMIT)
  if (columns === undefined)
    return `${symbol}  ${title} › ${styleText('dim', answer)}`.trimEnd()
  const room = columns - 4
  const answerRoom = Math.min(stringWidth(answer), Math.max(8, Math.floor(room / 2)))
  const shownAnswer = answerRoom === 0
    ? ''
    : fitWidth(answer, answerRoom + 1)
  const titleRoom = room - stringWidth(shownAnswer) - 3
  const shownTitle = titleRoom < 4
    ? ''
    : fitWidth(title, titleRoom + 1)
  return `${symbol}  ${shownTitle} › ${styleText('dim', shownAnswer)}`.trimEnd()
}

export const FILLED_HINT = 'Enter saves · Esc cancel'

/** What a prompt last drew: an abort closes it without a redraw, so the rows are still on screen. */
interface Frame {
  text: string
  erased: boolean
  quit: QuitReason | null
}

function createFrame(): Frame {
  return { text: '', erased: false, quit: null }
}

/** clack keeps its abort listener after the prompt ends and would write a stray newline on a later abort: forward only while it runs. */
function linkSignal(signal: AbortSignal | undefined) {
  const local = new AbortController()
  const forward = () => local.abort()
  if (signal?.aborted === true)
    local.abort()
  signal?.addEventListener('abort', forward, { once: true })
  return {
    signal: local.signal,
    unlink: () => signal?.removeEventListener('abort', forward),
  }
}

/** Rows `text` takes on screen: clack hard-wraps lines longer than the terminal. */
function screenRows(text: string, columns: number | undefined) {
  if (text === '')
    return 0
  return text.split('\n').reduce((rows, line) => rows + (columns === undefined
    ? 1
    : Math.max(1, Math.ceil(stringWidth(stripVTControlCharacters(line)) / columns))), 0)
}

/** Records the frame; an empty one (cancel, quit) is how clack erases the prompt. */
function drawn(frame: Frame, text: string) {
  frame.text = text
  frame.erased = text === ''
  return text
}

interface Closable {
  state: string
}

/** Ctrl+C and `q`: cancel so clack erases the frame; `run` calls `onQuit` afterwards. */
function quitFrom(prompt: Closable, frame: Frame, reason: QuitReason) {
  frame.quit = reason
  prompt.state = 'cancel'
}

function isCtrlC(char: string | undefined, key: { name?: string, ctrl?: boolean } | undefined) {
  return char === '\u0003' || (key?.ctrl === true && key.name === 'c')
}

/** Ctrl+D on an empty line closes clack's readline, so the prompt would never answer: cancel it like Esc. */
function isCtrlD(char: string | undefined, key: { name?: string, ctrl?: boolean } | undefined) {
  return char === '\u0004' || (key?.ctrl === true && key.name === 'd')
}

/**
 * clack's readline stops the process itself on Ctrl+Z and, back from it, pauses the input with raw mode off; with the signal
 * discarded (no job control) raw mode just stays off. With a `SIGTSTP` listener readline only emits the event: the TUI
 * suspends like on the home view, and the prompt is drawn again below whatever the shell printed.
 */
function hookSuspend(io: PromptIo, prompt: object) {
  const suspend = io.suspend
  const reader: unknown = Reflect.get(prompt, 'rl')
  if (suspend === undefined || !(reader instanceof Interface))
    return () => {}
  const onStop = () => suspend()
  reader.on('SIGTSTP', onStop)
  const unhookContinue = io.onContinue?.(() => {
    if (Reflect.get(prompt, 'state') !== 'active' || !Reflect.has(prompt, '_prevFrame'))
      return
    // A fresh frame at the cursor: the old one is above the shell's lines now.
    Reflect.set(prompt, '_prevFrame', '')
    io.output.emit('resize')
  }) ?? (() => {})
  return () => {
    reader.off('SIGTSTP', onStop)
    unhookContinue()
  }
}

/** Runs a clack core prompt. Esc and quit erase the frame entirely; so does an abort from outside. */
/**
 * `dropPaste`: menus and confirms ignore pasted text (it must not pick, confirm or quit). `onPaste`: text prompts take it
 * as one insert, so a pasted line break cannot submit.
 */
async function run<T>(io: PromptIo, prompt: { prompt: () => Promise<T | symbol | undefined> }, frame: Frame, link: { unlink: () => void }, options: { dropPaste?: boolean, onPaste?: (text: string) => void } = {}): Promise<T | null> {
  if (io.signal?.aborted === true) {
    link.unlink()
    return null
  }
  const release = options.dropPaste === true || options.onPaste !== undefined
    ? holdPaste(io.input, options.onPaste)
    : () => {}
  let value: T | symbol | undefined
  let unhook = () => {}
  try {
    const answer = prompt.prompt()
    unhook = hookSuspend(io, prompt)
    value = await answer
  }
  finally {
    unhook()
    release()
    link.unlink()
  }
  if (frame.quit !== null || isCancel(value) || value === undefined || typeof value === 'symbol') {
    io.output.write(frame.erased
      ? ERASE_BLANK_LINE
      : `\u001B[${screenRows(frame.text, columnsOf(io))}A\r\u001B[J`)
    if (frame.quit !== null)
      io.onQuit?.(frame.quit)
    return null
  }
  return value
}

function keyOf<V extends string>(option: MenuOption<V>, index: number, keys: 'letters' | 'numbers') {
  if (option.key !== undefined)
    return option.key
  return keys === 'numbers'
    ? index < 9
      ? String(index + 1)
      : ''
    : option.value.slice(0, 1)
}

/** Rows that fit: the whole list, or a window around the cursor with `…` rows. */
function windowed(count: number, cursor: number, room: number) {
  if (count <= room)
    return { start: 0, end: count }
  const size = Math.max(1, room - 2)
  const start = Math.min(Math.max(0, cursor - Math.floor(size / 2)), count - size)
  return { start, end: start + size }
}

/** Contract B: one menu for the launcher, the seed menu and every list. `null`: Esc. */
export function menu<V extends string>(io: PromptIo, opts: MenuOptions<V>): Promise<V | null> {
  const keyMode = opts.keys ?? 'letters'
  const keys = opts.options.map((option, index) => keyOf(option, index, keyMode))
  const usage = `↑↓ Enter · ${keyMode === 'numbers'
    ? 'number'
    : 'letter'} · Esc ${opts.escape ?? 'back'}`
  const labelWidth = Math.max(0, ...opts.options.map(option => stringWidth(option.label)))
  const frame = createFrame()
  const link = linkSignal(io.signal)
  const prompt = new SelectPrompt<MenuOption<V>>({
    input: io.input,
    output: io.output,
    signal: link.signal,
    options: [...opts.options],
    initialValue: opts.initialValue,
    render() {
      const columns = columnsOf(io)
      if (this.state === 'cancel')
        return drawn(frame, '')
      const current = this.options[this.cursor]
      if (this.state === 'submit') {
        if (current?.quits === true) {
          frame.quit = 'quit'
          return drawn(frame, '')
        }
        return drawn(frame, answered(opts.title, current?.label ?? '', columns))
      }
      const header = opts.header === undefined || opts.header.length === 0
        ? []
        : [
            ...dimRows(opts.header, columns),
            ACTIVE_BAR,
          ]
      const title = titleRows(styleText('cyan', S_STEP_ACTIVE), opts.title, columns)
      const room = (io.output.rows ?? 24) - title.length - header.length - 4
      const { start, end } = windowed(this.options.length, this.cursor, room)
      // One row per option (the window counts rows): long labels (snapshot names) are cut, `…` at the end.
      const width = columns === undefined
        ? labelWidth
        : Math.min(labelWidth, Math.max(4, columns - 3 - 2 - 3 - 1))
      const rows = this.options.slice(start, end).map((option, offset) => {
        const index = start + offset
        const active = index === this.cursor
        const radio = active
          ? styleText('green', S_RADIO_ACTIVE)
          : styleText('dim', S_RADIO_INACTIVE)
        const label = stringWidth(option.label) > width
          ? fitWidth(option.label, width + 1)
          : option.label
        const lead = `${(keys[index] ?? '').padEnd(1)}  ${label}${' '.repeat(Math.max(0, width - stringWidth(label)))}`
        const roomForHint = columns === undefined
          ? Number.POSITIVE_INFINITY
          : columns - 3 - 2 - stringWidth(lead) - 2
        const hint = option.hint === undefined || option.hint === '' || roomForHint < 4
          ? ''
          : `  ${fitWidth(option.hint, roomForHint + 1)}`
        if (option.disabled === true)
          return `${ACTIVE_BAR}  ${styleText('dim', `${S_RADIO_INACTIVE} ${lead}${hint}`)}`
        return `${ACTIVE_BAR}  ${radio} ${active
          ? lead
          : styleText('dim', lead)}${styleText('dim', hint)}`
      })
      if (start > 0)
        rows.unshift(`${ACTIVE_BAR}  ${styleText('dim', '…')}`)
      if (end < this.options.length)
        rows.push(`${ACTIVE_BAR}  ${styleText('dim', '…')}`)
      return drawn(frame, [
        ...title,
        ...header,
        ...rows,
        `${ACTIVE_BAR}  ${styleText('dim', usage)}`,
        styleText('cyan', S_BAR_END),
      ].join('\n'))
    },
  })
  prompt.on('key', (char, key) => {
    if (prompt.state !== 'active')
      return
    if (isCtrlC(char, key)) {
      quitFrom(prompt, frame, 'interrupt')
      return
    }
    if (isCtrlD(char, key)) {
      prompt.state = 'cancel'
      return
    }
    if (char === undefined || char === '')
      return
    const index = keys.findIndex(candidate => candidate !== '' && candidate.toLowerCase() === char.toLowerCase())
    const option = opts.options[index]
    if (option !== undefined) {
      if (option.disabled === true)
        return
      if (option.quits === true) {
        quitFrom(prompt, frame, 'quit')
        return
      }
      prompt.cursor = index
      prompt.value = option.value
      prompt.state = 'submit'
      prompt.emit('submit')
      return
    }
    if (char === 'q')
      quitFrom(prompt, frame, 'quit')
  })
  return run<V>(io, prompt, frame, link, { dropPaste: true })
}

/** Contract G: starts empty, the default as placeholder; Enter on empty takes it. `null`: Esc. */
export function text(io: PromptIo, opts: TextOptions): Promise<string | null> {
  const validate = opts.validate
  const shownDefault = opts.defaultValue ?? opts.placeholder ?? ''
  const frame = createFrame()
  const link = linkSignal(io.signal)
  const prompt = new TextPrompt({
    input: io.input,
    output: io.output,
    signal: link.signal,
    defaultValue: opts.defaultValue,
    validate: validate === undefined
      ? undefined
      : value => validate(value ?? ''),
    render() {
      const columns = columnsOf(io)
      if (this.state === 'cancel')
        return drawn(frame, '')
      // The default and hint can come from a seed release: no control characters reach the terminal.
      if (this.state === 'submit') {
        return drawn(frame, answered(opts.title, escapeControl(this.value === undefined || this.value === ''
          ? shownDefault
          : this.value), columns))
      }
      const placeholder = escapeControl(shownDefault)
      const field = this.userInput === ''
        ? placeholder === ''
          ? styleText('inverse', ' ')
          : `${styleText('inverse', placeholder.slice(0, 1))}${styleText('dim', placeholder.slice(1))}`
        : this.userInputWithCursor
      const rows = [
        ...titleRows(styleText('cyan', S_STEP_ACTIVE), opts.title, columns),
        ...dimRows(opts.details ?? [], columns),
        `${ACTIVE_BAR}  ${field}`,
      ]
      if (this.state === 'error')
        rows.push(`${styleText('yellow', S_BAR)}  ${styleText('yellow', this.error)}`)
      rows.push(...dimRows([
        this.userInput === ''
          ? escapeControl(opts.hint)
          : FILLED_HINT,
      ], columns), styleText('cyan', S_BAR_END))
      return drawn(frame, rows.join('\n'))
    },
  })
  prompt.on('key', (char, key) => {
    if (prompt.state === 'active' && isCtrlC(char, key))
      quitFrom(prompt, frame, 'interrupt')
    else if (prompt.state === 'active' && isCtrlD(char, key) && prompt.userInput === '')
      prompt.state = 'cancel'
  })
  return run<string>(io, prompt, frame, link, {
    onPaste: (pasted) => {
      const line = pastedLine(pasted)
      // Readline inserts it at the cursor and the prompt reads its line back, as for typed keys.
      if (line !== '')
        io.input.emit('keypress', line, { sequence: line })
    },
  })
}

/**
 * Pasted text for a one-line field: trailing line breaks dropped, inner ones and tabs as spaces, other control
 * characters (escape sequences) removed, so nothing reaches the terminal raw.
 */
export function pastedLine(text: string) {
  const line = text
    .replace(/(?:\r\n|\r|\n)+$/, '')
    .replace(/\r\n|[\r\n\t]/g, ' ')
  // eslint-disable-next-line no-control-regex -- removing control characters is the point
  return stripVTControlCharacters(line).replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
}

/** Contract G: the facts inside the frame, `y/n`, Enter takes the highlighted answer. `null`: Esc. */
export function confirm(io: PromptIo, opts: ConfirmOptions): Promise<boolean | null> {
  const frame = createFrame()
  const link = linkSignal(io.signal)
  const prompt = new ConfirmPrompt({
    input: io.input,
    output: io.output,
    signal: link.signal,
    active: 'Yes',
    inactive: 'No',
    initialValue: opts.initialValue,
    render() {
      const columns = columnsOf(io)
      if (this.state === 'cancel')
        return drawn(frame, '')
      if (this.state === 'submit') {
        return drawn(frame, answered(opts.title, this.value === true
          ? 'Yes'
          : 'No', columns))
      }
      const yes = this.value === true
      const choice = `${yes
        ? styleText('green', S_RADIO_ACTIVE)
        : styleText('dim', S_RADIO_INACTIVE)} ${yes
        ? 'Yes'
        : styleText('dim', 'Yes')} ${styleText('dim', '/')} ${yes
        ? styleText('dim', S_RADIO_INACTIVE)
        : styleText('green', S_RADIO_ACTIVE)} ${yes
        ? styleText('dim', 'No')
        : 'No'}`
      return drawn(frame, [
        ...titleRows(styleText('cyan', S_STEP_ACTIVE), opts.title, columns),
        ...dimRows(opts.details ?? [], columns),
        `${ACTIVE_BAR}  ${choice}`,
        ...dimRows([`y/n · Enter = ${yes ? 'Yes' : 'No'} · Esc cancel`], columns),
        styleText('cyan', S_BAR_END),
      ].join('\n'))
    },
  })
  prompt.on('key', (char, key) => {
    if (prompt.state === 'active' && (char === 'q' || isCtrlC(char, key))) {
      quitFrom(prompt, frame, char === 'q'
        ? 'quit'
        : 'interrupt')
    }
    else if (prompt.state === 'active' && isCtrlD(char, key)) {
      prompt.state = 'cancel'
    }
  })
  return run<boolean>(io, prompt, frame, link, { dropPaste: true })
}
