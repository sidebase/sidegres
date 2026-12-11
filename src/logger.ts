import type { LogLevel } from './config/index.ts'

export type LogFn = (message: string, ...args: unknown[]) => void

export interface Logger {
  debug: LogFn
  info: LogFn
  warn: LogFn
  error: LogFn
  /** Lets callers skip building debug-only text; unknown means every level may be logged. */
  readonly level?: LogLevel
}

export function logsDebug(logger: Logger) {
  return logger.level === undefined || logger.level === 'debug'
}

function noop() {}

export const silentLogger: Logger = {
  level: 'silent',
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
}

// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/g

/** Text from a seed release for the terminal: control characters (escape sequences, newlines) shown as `\uXXXX`. */
export function escapeControl(text: string) {
  return text.replace(CONTROL, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
}
