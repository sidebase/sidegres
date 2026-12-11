import type { ConsolaReporter, LogObject } from 'consola'
import type { LogLevel } from '../../config/index.ts'
import type { Logger } from '../../logger.ts'
import process from 'node:process'
import { formatWithOptions, stripVTControlCharacters, styleText } from 'node:util'
import { createConsola, LogLevels } from 'consola'
import { wrapWords } from './wrap.ts'

export interface TextSink {
  write: (chunk: string) => unknown
}

export interface CliLoggerOptions {
  level: LogLevel
  /** Pretty (coloured) output; plain lines otherwise. */
  tty: boolean
  /** `NO_COLOR` is set. */
  noColor: boolean
  stdout?: TextSink
  stderr?: TextSink
  /** Terminal width: long lines wrap below the message column (paths at `/`). */
  columns?: () => number | undefined
  /** `stderr` is not the terminal a live view draws on (redirected): warnings and errors still reach it while captured. */
  stderrSeparate?: boolean
}

type Style = Parameters<typeof styleText>[0]

export type LogLineLevel = 'debug' | 'info' | 'warn' | 'error'

export interface LogLine {
  level: LogLineLevel
  /** Formatted message without escape codes, timestamp or level word; unwrapped. */
  plain: string
  /** Epoch milliseconds. */
  at: number
}

const LEVEL_WORDS = new Map<number, { word: LogLineLevel, style: Style }>([
  [
    LogLevels.fatal,
    { word: 'error', style: 'red' },
  ],
  [
    LogLevels.error,
    { word: 'error', style: 'red' },
  ],
  [
    LogLevels.warn,
    { word: 'warn', style: 'yellow' },
  ],
  [
    LogLevels.info,
    { word: 'info', style: 'cyan' },
  ],
  [
    LogLevels.debug,
    { word: 'debug', style: 'gray' },
  ],
  [
    LogLevels.trace,
    { word: 'debug', style: 'gray' },
  ],
])

function pad(value: number, length = 2) {
  return String(value).padStart(length, '0')
}

function timestamp(date: Date) {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}

/** `HH:MM:SS.mmm level ` */
const PREFIX_WIDTH = 19

function wrapMessage(message: string, columns: number | undefined) {
  if (columns === undefined || columns <= PREFIX_WIDTH + 20 || message.includes('\n') || message.includes('\u001B'))
    return message
  return wrapWords(message, columns - PREFIX_WIDTH).join(`\n${' '.repeat(PREFIX_WIDTH)}`)
}

/** One line per entry: `HH:MM:SS.mmm level message`. Levels are words, colour is only decoration. */
function lineReporter(options: { color: boolean, emit: (line: LogLine, terminal: string, warning: boolean) => void, columns?: () => number | undefined }): ConsolaReporter {
  function paint(style: Style, text: string) {
    return options.color
      ? styleText(style, text, { validateStream: false })
      : text
  }
  return {
    log(entry: LogObject) {
      const level = LEVEL_WORDS.get(entry.level) ?? { word: 'info', style: 'cyan' }
      // No printf: messages carry SQL that may contain `%s`; extra args are appended inspected.
      const text = formatWithOptions({ colors: options.color }, '%s', ...entry.args)
      const terminal = `${paint('dim', timestamp(entry.date))} ${paint(level.style, level.word.padEnd(5))} ${wrapMessage(text, options.columns?.())}\n`
      options.emit(
        {
          level: level.word,
          plain: stripVTControlCharacters(text),
          at: entry.date.getTime(),
        },
        terminal,
        entry.level <= LogLevels.warn,
      )
    },
  }
}

export interface CliLogger extends Logger {
  readonly level: LogLevel
  /** E.g. the `d` shortcut toggling debug output. */
  setLevel: (level: LogLevel) => void
  holdOutput: () => () => void
  /** Lines held right now (omitted ones included), and the warn and error lines among them. */
  readonly held: { lines: number, warnings: number, errors: number }
  /** Lines written to the terminal so far (held ones once flushed): tells whether anything was printed since. */
  readonly written: number
  /** Route lines to `onLine` instead of the terminal until released; a hold still wins. The latest capture is active. */
  capture: (onLine: (line: LogLine) => void) => () => void
  /** Calls `onLine` after a line went to the terminal (not held or captured), until released. */
  watch: (onLine: (line: LogLine) => void) => () => void
  /** The last lines logged (printed, held or captured), oldest first. */
  recent: () => LogLine[]
  /** Adds a line to `recent` only, when its level is logged: a view already shows its text. */
  remember: (line: LogLine) => void
}

const MAX_HELD_LINES = 1000
const MAX_RECENT_LINES = 1000

interface PendingLine {
  sink: TextSink
  terminal: string
  line: LogLine
}

export function createCliLogger(options: CliLoggerOptions): CliLogger {
  let level = options.level
  const stdout = options.stdout ?? process.stdout
  const stderr = options.stderr ?? process.stderr
  const pending: PendingLine[] = []
  const recent: LogLine[] = []
  const consumers: Array<{ onLine: (line: LogLine) => void }> = []
  const watchers = new Set<(line: LogLine) => void>()
  let holds = 0
  let omitted = 0
  // Of the omitted lines: the result block still counts them.
  let omittedWarnings = 0
  let omittedErrors = 0
  let written = 0

  function remember(line: LogLine) {
    if (recent.length === MAX_RECENT_LINES) {
      recent.shift()
    }
    recent.push(line)
  }

  function emit(line: LogLine, terminal: string, warning: boolean) {
    remember(line)
    const sink = warning
      ? stderr
      : stdout
    if (holds > 0) {
      if (pending.length === MAX_HELD_LINES) {
        const dropped = pending.shift()
        omitted++
        if (dropped?.line.level === 'warn')
          omittedWarnings++
        else if (dropped?.line.level === 'error')
          omittedErrors++
      }
      pending.push({ sink, terminal, line })
      return
    }
    const consumer = consumers.at(-1)?.onLine
    if (consumer !== undefined) {
      consumer(line)
      keepSeparate(sink, terminal)
      return
    }
    written++
    sink.write(terminal)
    for (const watcher of [...watchers])
      watcher(line)
  }

  function keepSeparate(sink: TextSink, terminal: string) {
    if (options.stderrSeparate === true && sink === stderr)
      sink.write(terminal)
  }

  const consola = createConsola({
    level: LogLevels[options.level],
    throttle: 0,
    reporters: [
      lineReporter({
        color: options.tty && !options.noColor,
        emit,
        ...(options.columns === undefined
          ? {}
          : { columns: options.columns }),
      }),
    ],
  })
  return {
    debug: (message, ...args) => consola.debug(message, ...args),
    info: (message, ...args) => consola.info(message, ...args),
    warn: (message, ...args) => consola.warn(message, ...args),
    error: (message, ...args) => consola.error(message, ...args),
    get level() {
      return level
    },
    get written() {
      return written
    },
    get held() {
      return {
        lines: pending.length + omitted,
        warnings: omittedWarnings + pending.filter(entry => entry.line.level === 'warn').length,
        errors: omittedErrors + pending.filter(entry => entry.line.level === 'error').length,
      }
    },
    holdOutput() {
      holds++
      let active = true
      return () => {
        if (!active) {
          return
        }
        active = false
        if (--holds !== 0) {
          return
        }
        const consumer = consumers.at(-1)?.onLine
        if (omitted > 0) {
          const notice = `${omitted} earlier log lines omitted while a view was open`
          if (consumer === undefined) {
            stdout.write(`  ${notice}\n`)
          }
          else {
            consumer({
              level: 'info',
              plain: notice,
              at: Date.now(),
            })
          }
          omitted = 0
        }
        omittedWarnings = 0
        omittedErrors = 0
        for (const entry of pending.splice(0)) {
          if (consumer === undefined) {
            written++
            entry.sink.write(entry.terminal)
          }
          else {
            consumer(entry.line)
            keepSeparate(entry.sink, entry.terminal)
          }
        }
      }
    },
    capture(onLine) {
      const entry = { onLine }
      consumers.push(entry)
      return () => {
        const index = consumers.indexOf(entry)
        if (index !== -1) {
          consumers.splice(index, 1)
        }
      }
    },
    watch(onLine) {
      const watcher = (line: LogLine) => onLine(line)
      watchers.add(watcher)
      return () => {
        watchers.delete(watcher)
      }
    },
    recent: () => [...recent],
    remember(line) {
      if (LogLevels[line.level] <= LogLevels[level])
        remember(line)
    },
    setLevel(next) {
      level = next
      consola.level = LogLevels[next]
    },
  }
}
