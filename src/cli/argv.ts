import type { ArgsDef } from 'citty'
import type { ParseArgsConfig } from 'node:util'
import { parseArgs } from 'node:util'
import { SidegresError } from '../errors.ts'

const ROOT_FLAGS = new Set(['--help', '-h', '--version', '-v'])
/** Flags that may be given more than once; read them with `collectRepeated`, citty keeps only one value. */
const REPEATABLE_FLAGS: ReadonlySet<string> = new Set(['set'])

export interface DefaultSubCommand {
  name: string
  subCommands: ReadonlySet<string>
}

/**
 * citty passes no flags to a default sub-command, so `start` is inserted when the first argument is not a command, and
 * a group's default (`seed` → `seed run`) when the next argument is not one of its sub-commands (help stays the group's).
 */
export function withDefaultCommand(rawArgs: readonly string[], commands: ReadonlySet<string>, defaults: Readonly<Record<string, DefaultSubCommand>> = {}): string[] {
  const first = rawArgs[0]
  const args = first !== undefined && (commands.has(first) || (rawArgs.length === 1 && ROOT_FLAGS.has(first)))
    ? [...rawArgs]
    : ['start', ...rawArgs]
  const [command = '', next, ...rest] = args
  const group = Object.hasOwn(defaults, command)
    ? defaults[command]
    : undefined
  if (group === undefined || (next !== undefined && (group.subCommands.has(next) || next === '--help' || next === '-h'))) {
    return args
  }
  return next === undefined
    ? [command, group.name]
    : [command, group.name, next, ...rest]
}

export function wantsVersion(rawArgs: readonly string[]) {
  for (const arg of rawArgs) {
    if (arg === '--') {
      break
    }
    if (arg === '--version' || arg === '-v') {
      return true
    }
  }
  return false
}

/** Citty accepts unknown flags and extra positionals, which can silently drop a typo in a destructive selector. */
export function validateCommandArgs(rawArgs: string[], definitions: ArgsDef) {
  const options: NonNullable<ParseArgsConfig['options']> = {}
  let positionalLimit = 0
  for (const [name, definition] of Object.entries(definitions)) {
    if (definition.type === 'positional') {
      positionalLimit++
      continue
    }
    const type = definition.type === 'boolean'
      ? 'boolean'
      : 'string'
    const alias = 'alias' in definition
      ? definition.alias
      : undefined
    const aliases = typeof alias === 'string'
      ? [alias]
      : alias ?? []
    const short = aliases.find(name => name.length === 1)
    const multiple = REPEATABLE_FLAGS.has(name)
    options[name] = short === undefined
      ? { type, multiple }
      : { type, multiple, short }
    const camelName = name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
    for (const alias of [...aliases, camelName]) {
      if (alias !== name) {
        options[alias] = { type, multiple }
      }
    }
  }
  const { tokens, positionals } = parseArgs({
    args: rawArgs,
    options,
    allowPositionals: true,
    strict: false,
    tokens: true,
  })
  for (const token of tokens) {
    if (token.kind !== 'option') {
      continue
    }
    const negative = token.rawName.startsWith('--no-')
    const name = negative
      ? token.name.slice(3)
      : token.name
    const option = Object.hasOwn(options, name)
      ? options[name]
      : undefined
    if (!option) {
      throw new SidegresError('USAGE', `Unknown option ${token.rawName}`)
    }
    if (negative) {
      if (option.type !== 'boolean' || token.value !== undefined) {
        throw new SidegresError('USAGE', `Invalid negation ${token.rawName}`)
      }
      continue
    }
    if (option.type === 'boolean') {
      if (token.value !== undefined && token.value !== 'true' && token.value !== 'false') {
        throw new SidegresError('USAGE', `Option ${token.rawName} expects true or false`)
      }
    }
    else if (token.value === undefined || (!token.inlineValue && isOptionLike(token.value, options))) {
      throw new SidegresError('USAGE', `Option ${token.rawName} requires a value`)
    }
  }
  if (positionals.length > positionalLimit) {
    throw new SidegresError('USAGE', `Unexpected positional argument ${JSON.stringify(positionals[positionalLimit])}`)
  }
}

/** A separate value that is itself a flag (`--set --dir x`, `--set -y`): the flag lacks its value. */
function isOptionLike(value: string, options: NonNullable<ParseArgsConfig['options']>) {
  if (value.startsWith('--'))
    return true
  if (!value.startsWith('-') || value.length !== 2)
    return false
  const letter = value.slice(1)
  return Object.values(options).some(option => option.short === letter)
}

/** All values of a repeatable string flag (`--name value`, `--name=value`), in order. */
export function collectRepeated(rawArgs: readonly string[], name: string): string[] {
  const { tokens } = parseArgs({
    args: [...rawArgs],
    options: {
      [name]: { type: 'string', multiple: true },
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  })
  const values: string[] = []
  for (const token of tokens) {
    if (token.kind !== 'option' || token.name !== name) {
      continue
    }
    if (token.value === undefined || (!token.inlineValue && token.value.startsWith('--'))) {
      throw new SidegresError('USAGE', `Option ${token.rawName} requires a value`)
    }
    values.push(token.value)
  }
  return values
}

/** `key=value` pairs; the first `=` splits, a later pair wins for the same key. */
export function parseSetFlags(values: readonly string[]): Record<string, string> {
  return Object.fromEntries(values.map((pair) => {
    const separator = pair.indexOf('=')
    if (separator === -1) {
      throw new SidegresError('USAGE', `--set expects key=value, got ${JSON.stringify(pair)}`)
    }
    if (separator === 0) {
      throw new SidegresError('USAGE', `--set needs a key before =, got ${JSON.stringify(pair)}`)
    }
    return [
      pair.slice(0, separator),
      pair.slice(separator + 1),
    ]
  }))
}
