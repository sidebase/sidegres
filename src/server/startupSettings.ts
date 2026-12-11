import type { IdleTimeoutSetting } from './idleTimeouts.ts'
import { IDLE_TIMEOUT_SETTINGS, readIdleTimeout } from './idleTimeouts.ts'
import { findRefusedSetting } from './settingsGuard.ts'

/** Startup parameters that are no settings, and client_encoding (pinned to UTF8, see `startup`). */
const NOT_SETTINGS = new Set([
  'user',
  'database',
  'replication',
  'options',
  'client_encoding',
])
const SETTING_NAME = /^[a-z_][\w$]*(?:\.[a-z_][\w$]*)*$/i
const SYNTAX_ERROR = '42601'
const UNDEFINED_OBJECT = '42704'
const INVALID_PARAMETER_VALUE = '22023'
const FEATURE_NOT_SUPPORTED = '0A000'

export interface StartupSettings {
  /** Settings for PGlite, by lowercase name. */
  settings: Map<string, string>
  /** Idle timeouts in ms, timed by the server. */
  idleTimeouts: Map<IdleTimeoutSetting, number>
  /** client_encoding from the parameter or from `options`. */
  clientEncoding: string | undefined
}

export interface StartupSettingsError {
  code: string
  text: string
}

/** Like Postgres's `pg_split_opts`: words split at whitespace, a backslash keeps the next character. */
export function splitOptions(options: string): string[] {
  const words: string[] = []
  let word: string | null = null
  let escaped = false
  for (const char of options) {
    if (escaped) {
      word = (word ?? '') + char
      escaped = false
    }
    else if (char === '\\') {
      escaped = true
      word ??= ''
    }
    else if (/\s/.test(char)) {
      if (word !== null)
        words.push(word)
      word = null
    }
    else {
      word = (word ?? '') + char
    }
  }
  if (word !== null)
    words.push(word)
  return words
}

/** `-c name=value`, `-cname=value` and `--name=value`, as Postgres reads them from `options`. */
function optionSettings(options: string): Array<[string, string]> | StartupSettingsError {
  const words = splitOptions(options)
  const settings: Array<[string, string]> = []
  for (let at = 0; at < words.length; at++) {
    const word = words[at] ?? ''
    let assignment: string | undefined
    if (word === '-c')
      assignment = words[++at]
    else if (word.startsWith('-c'))
      assignment = word.slice(2)
    else if (word.startsWith('--') && word.length > 2)
      assignment = word.slice(2)
    else
      return { code: SYNTAX_ERROR, text: `invalid command-line argument for server process: ${word}` }
    const equals = assignment?.indexOf('=') ?? -1
    if (assignment === undefined || equals <= 0) {
      return assignment === undefined || assignment === ''
        ? { code: SYNTAX_ERROR, text: `invalid command-line argument for server process: ${word}` }
        : { code: SYNTAX_ERROR, text: `-c ${assignment} requires a value` }
    }
    settings.push([
      assignment.slice(0, equals).replaceAll('-', '_'),
      assignment.slice(equals + 1),
    ])
  }
  return settings
}

/**
 * The settings a startup packet asks for: `options`, then its parameters other than user, database and replication
 * (later ones win, as in Postgres). Fails like Postgres's FATAL for a malformed `options`, a refused setting or a bad idle timeout.
 */
export function readStartupSettings(params: Readonly<Record<string, string>>): StartupSettings | StartupSettingsError {
  const fromOptions = params.options === undefined
    ? []
    : optionSettings(params.options)
  if (!Array.isArray(fromOptions))
    return fromOptions
  const result: StartupSettings = {
    settings: new Map(),
    idleTimeouts: new Map(),
    clientEncoding: params.client_encoding,
  }
  const all = [
    ...fromOptions,
    ...Object.entries(params).filter(([name]) => !NOT_SETTINGS.has(name.toLowerCase()) && !name.startsWith('_pq_.')),
  ]
  for (const [rawName, value] of all) {
    const name = rawName.toLowerCase()
    if (!SETTING_NAME.test(name))
      return { code: UNDEFINED_OBJECT, text: `unrecognized configuration parameter "${rawName}"` }
    if (name === 'client_encoding') {
      result.clientEncoding = value
      continue
    }
    const idle = IDLE_TIMEOUT_SETTINGS.find(setting => setting === name)
    if (idle !== undefined) {
      const timeout = readIdleTimeout(idle, value)
      if ('error' in timeout)
        return { code: INVALID_PARAMETER_VALUE, text: timeout.error }
      result.idleTimeouts.set(idle, timeout.ms)
      continue
    }
    const refused = findRefusedSetting(`SET ${name} = '${value.replaceAll(`'`, `''`)}'`)
    if (refused !== null)
      return { code: FEATURE_NOT_SUPPORTED, text: refused }
    result.settings.set(name, value)
  }
  return result
}
