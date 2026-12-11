import type { z } from 'zod'
import type { SeedAuto, SeedDefinition } from '../seed/define.ts'
import type { LogLevel, ServerOptions } from './schema.ts'
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'pathe'
import {
  DEFAULT_BORROW_AFTER_MS,
  DEFAULT_HOME_DIR_NAME,
  DEFAULT_HOSTS,
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_MAX_CONNECTIONS,
  DEFAULT_PORT,
  DEFAULT_SHADOW_DATABASE,
  MEMORY_DATA_DIR,
  WAL_FLUSH_INTERVAL_MS,
} from '../defaults.ts'
import { SidegresError } from '../errors.ts'
import { resolveOwnPackageAsFallback } from './ownPackage.ts'
import { envBoolean, fileConfigSchema, listString, logLevelSchema, MAIN_ALIAS_SHADOW_CONFLICT, mainAliasConflictsWithShadow, maxConnectionsString, msString, nonEmptyString, portString, seedAutoString, shadowDatabaseNameString } from './schema.ts'

export const CONFIG_FILE_NAMES = ['sidegres.config.ts', 'sidegres.config.mjs', 'sidegres.config.js'] as const

/** Raw CLI flags as citty delivers them. Leave unset flags `undefined` (no citty defaults). */
export interface ConfigFlags {
  port?: string
  host?: string
  dir?: string
  dataDir?: string
  config?: string
  logLevel?: string
  debug?: boolean
  memory?: boolean
  lockTimeout?: string
  maxConnections?: string
  extension?: string
  autoCreateExtension?: boolean
  syncCommit?: boolean
  borrowMs?: string
  shadowDatabase?: string
  /** `false` from `--no-shadow`. */
  shadow?: boolean
  healthFile?: string
  /** `false` from `--no-interactive`. */
  interactive?: boolean
  /** `--seed` (automatic action on) / `--no-seed` (off). */
  seed?: boolean
}

export interface ResolveOptionsInput {
  flags?: ConfigFlags
  env?: Readonly<Record<string, string | undefined>>
  cwd: string
  /** Default for `interactive`: stdin and stdout are TTYs. */
  isTTY?: boolean
  /** Parent of the memory-mode home directory. Default `os.tmpdir()`. */
  tmpDir?: string
  randomId?: () => string
}

export type ConfigIssueSource = 'flag' | 'env' | 'file'

export interface ConfigIssue {
  source: ConfigIssueSource
  /** Flag (`--port`), environment name (`SIDEGRES_PORT`) or file key (`prisma.borrowAfterMs`). */
  key: string
  message: string
  /** Absolute config file path for `file` issues. */
  file?: string
}

interface Layer {
  port?: number
  hosts?: string[]
  mainDatabaseAliases?: string[]
  dir?: string
  dataDir?: string
  extensions?: string[]
  autoCreateExtension?: boolean
  syncCommit?: boolean
  shadowDatabase?: string | false
  borrowAfterMs?: number
  lockTimeoutMs?: number
  maxConnections?: number
  healthFile?: string
  logLevel?: LogLevel
  interactive?: boolean
  excludeTables?: string[]
  seed?: SeedDefinition
  /** `true`: `--seed`, the definition's action or `refresh` when it is off. */
  seedAuto?: SeedAuto | true
  configMtimeMs?: number
}

type Reader = <T>(key: string, raw: unknown, schema: z.ZodType<T>) => T | undefined

function reader(issues: ConfigIssue[], source: ConfigIssueSource): Reader {
  return (key, raw, schema) => {
    if (raw === undefined) {
      return undefined
    }
    const result = schema.safeParse(raw)
    if (result.success) {
      return result.data
    }
    for (const issue of result.error.issues) {
      issues.push({ source, key, message: issue.message })
    }
    return undefined
  }
}

function absolutePath(path: string | undefined, base: string) {
  return path === undefined
    ? undefined
    : resolve(base, path)
}

function dataDirPath(path: string | undefined, base: string) {
  return path === MEMORY_DATA_DIR
    ? MEMORY_DATA_DIR
    : absolutePath(path, base)
}

function flagLayer(flags: ConfigFlags, cwd: string, issues: ConfigIssue[]): Layer {
  const read = reader(issues, 'flag')
  const layer: Layer = {
    port: read('--port', flags.port, portString),
    hosts: read('--host', flags.host, listString),
    dir: absolutePath(read('--dir', flags.dir, nonEmptyString), cwd),
    dataDir: dataDirPath(read('--data-dir', flags.dataDir, nonEmptyString), cwd),
    extensions: read('--extension', flags.extension, listString),
    autoCreateExtension: flags.autoCreateExtension,
    syncCommit: flags.syncCommit,
    shadowDatabase: read('--shadow-database', flags.shadowDatabase, shadowDatabaseNameString),
    borrowAfterMs: read('--borrow-ms', flags.borrowMs, msString),
    lockTimeoutMs: read('--lock-timeout', flags.lockTimeout, msString),
    maxConnections: read('--max-connections', flags.maxConnections, maxConnectionsString),
    healthFile: absolutePath(read('--health-file', flags.healthFile, nonEmptyString), cwd),
    logLevel: read('--log-level', flags.logLevel, logLevelSchema),
    interactive: flags.interactive,
    seedAuto: flags.seed === false
      ? false
      : flags.seed,
  }
  if (flags.memory === true) {
    if (flags.dataDir !== undefined && flags.dataDir !== MEMORY_DATA_DIR) {
      issues.push({ source: 'flag', key: '--memory', message: 'cannot be combined with --data-dir' })
    }
    if (flags.dir !== undefined) {
      issues.push({ source: 'flag', key: '--memory', message: 'cannot be combined with --dir: memory mode uses a temporary home directory' })
    }
    layer.dataDir = MEMORY_DATA_DIR
  }
  if (flags.shadow === false) {
    layer.shadowDatabase = false
  }
  if (flags.debug === true) {
    layer.logLevel = 'debug'
  }
  return layer
}

function envLayer(env: Readonly<Record<string, string | undefined>>, cwd: string, issues: ConfigIssue[]): Layer {
  const read = reader(issues, 'env')
  const layer: Layer = {
    port: read('SIDEGRES_PORT', env.SIDEGRES_PORT, portString),
    hosts: read('SIDEGRES_HOST', env.SIDEGRES_HOST, listString),
    dir: absolutePath(read('SIDEGRES_DIR', env.SIDEGRES_DIR, nonEmptyString), cwd),
    dataDir: dataDirPath(read('SIDEGRES_DATA_DIR', env.SIDEGRES_DATA_DIR, nonEmptyString), cwd),
    extensions: read('SIDEGRES_EXTENSIONS', env.SIDEGRES_EXTENSIONS, listString),
    autoCreateExtension: read('SIDEGRES_AUTO_CREATE_EXTENSION', env.SIDEGRES_AUTO_CREATE_EXTENSION, envBoolean),
    syncCommit: read('SIDEGRES_SYNC_COMMIT', env.SIDEGRES_SYNC_COMMIT, envBoolean),
    shadowDatabase: read('SIDEGRES_SHADOW_DATABASE', env.SIDEGRES_SHADOW_DATABASE, shadowDatabaseNameString),
    borrowAfterMs: read('SIDEGRES_TX_BORROW_MS', env.SIDEGRES_TX_BORROW_MS, msString),
    lockTimeoutMs: read('SIDEGRES_LOCK_TIMEOUT', env.SIDEGRES_LOCK_TIMEOUT, msString),
    maxConnections: read('SIDEGRES_MAX_CONNECTIONS', env.SIDEGRES_MAX_CONNECTIONS, maxConnectionsString),
    healthFile: absolutePath(read('SIDEGRES_HEALTH_FILE', env.SIDEGRES_HEALTH_FILE, nonEmptyString), cwd),
    logLevel: read('SIDEGRES_LOG_LEVEL', env.SIDEGRES_LOG_LEVEL, logLevelSchema),
    seedAuto: read('SIDEGRES_SEED_AUTO', env.SIDEGRES_SEED_AUTO, seedAutoString),
  }
  if (read('SIDEGRES_DEBUG', env.SIDEGRES_DEBUG, envBoolean) === true) {
    layer.logLevel = 'debug'
  }
  return layer
}

async function isFile(path: string) {
  try {
    return (await stat(path)).isFile()
  }
  catch {
    return false
  }
}

async function findConfigFile(flags: ConfigFlags, env: Readonly<Record<string, string | undefined>>, cwd: string, issues: ConfigIssue[]) {
  let explicit: { source: ConfigIssueSource, key: string, value: string } | null = null
  if (flags.config !== undefined) {
    explicit = { source: 'flag', key: '--config', value: flags.config }
  }
  else if (env.SIDEGRES_CONFIG !== undefined) {
    explicit = { source: 'env', key: 'SIDEGRES_CONFIG', value: env.SIDEGRES_CONFIG }
  }
  if (explicit) {
    const path = reader(issues, explicit.source)(explicit.key, explicit.value, nonEmptyString)
    if (path === undefined) {
      return null
    }
    const file = resolve(cwd, path)
    if (!await isFile(file)) {
      issues.push({ source: explicit.source, key: explicit.key, message: `config file not found: ${file}` })
      return null
    }
    return file
  }
  for (const name of CONFIG_FILE_NAMES) {
    const file = join(cwd, name)
    if (await isFile(file)) {
      return file
    }
  }
  return null
}

async function importDefault(file: string): Promise<{ value: unknown, mtimeMs: number } | { error: string }> {
  try {
    const url = pathToFileURL(file)
    const { mtimeMs } = await stat(file)
    // import() caches by URL; the mtime lets a later resolve see edits.
    url.searchParams.set('t', String(mtimeMs))
    resolveOwnPackageAsFallback()
    const module: unknown = await import(url.href)
    if (typeof module !== 'object' || module === null || !('default' in module)) {
      return { error: 'has no default export' }
    }
    return { value: module.default, mtimeMs }
  }
  catch (error) {
    return {
      error: `could not be loaded: ${error instanceof Error
        ? error.message
        : String(error)}`,
    }
  }
}

async function fileLayer(file: string, issues: ConfigIssue[]): Promise<Layer> {
  const loaded = await importDefault(file)
  if ('error' in loaded) {
    issues.push({
      source: 'file',
      key: '(file)',
      message: loaded.error,
      file,
    })
    return {}
  }
  const result = fileConfigSchema.safeParse(loaded.value)
  if (!result.success) {
    for (const issue of result.error.issues) {
      const path = issue.path.map(String)
      if (issue.code === 'unrecognized_keys') {
        for (const key of issue.keys) {
          issues.push({
            source: 'file',
            key: [...path, key].join('.'),
            message: 'unknown key',
            file,
          })
        }
        continue
      }
      issues.push({
        source: 'file',
        key: path.length === 0
          ? '(root)'
          : path.join('.'),
        message: issue.message,
        file,
      })
    }
    return {}
  }
  const config = result.data
  const base = dirname(file)
  return {
    port: config.port,
    hosts: config.hosts,
    mainDatabaseAliases: config.mainDatabaseAliases,
    dir: absolutePath(config.dir, base),
    dataDir: dataDirPath(config.dataDir, base),
    extensions: config.extensions,
    autoCreateExtension: config.autoCreateExtension,
    syncCommit: config.syncCommit,
    shadowDatabase: config.prisma?.shadowDatabase,
    borrowAfterMs: config.prisma?.borrowAfterMs,
    lockTimeoutMs: config.lockTimeoutMs,
    maxConnections: config.maxConnections,
    healthFile: absolutePath(config.healthFile, base),
    logLevel: config.logLevel,
    excludeTables: config.delta?.excludeTables,
    seed: config.seed,
    configMtimeMs: loaded.mtimeMs,
  }
}

/** `--no-seed` = off; `--seed` = the environment's action if on, else `seed.auto` if on, else `refresh`. */
function seedAutoFor(flag: Layer['seedAuto'], env: Layer['seedAuto'], seed: SeedDefinition | null): SeedAuto | null {
  if (flag !== true) {
    return flag ?? (env === true
      ? null
      : env) ?? null
  }
  if (env !== undefined && env !== false && env !== true)
    return env
  return seed === null || seed.auto === false
    ? 'refresh'
    : seed.auto
}

function withoutEmpty(env: Readonly<Record<string, string | undefined>>) {
  return Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined && value !== ''))
}

function formatIssue(issue: ConfigIssue) {
  const where = issue.source === 'file'
    ? `${issue.file ?? 'config file'} ${issue.key}`
    : issue.key
  return `${where}: ${issue.message}`
}

/** Captures explicitly configured locations before deriving the home and data directories. */
export async function resolveOptionsWithLocation(input: ResolveOptionsInput): Promise<{
  options: ServerOptions
  location: { homeDir?: string, dataDir?: string }
}> {
  const flags = input.flags ?? {}
  const env = withoutEmpty(input.env ?? {})
  const cwd = resolve(input.cwd)
  const issues: ConfigIssue[] = []

  const configFile = await findConfigFile(flags, env, cwd, issues)
  const flagValues = flagLayer(flags, cwd, issues)
  const envValues = envLayer(env, cwd, issues)
  const layers = [
    flagValues,
    envValues,
    configFile === null
      ? {}
      : await fileLayer(configFile, issues),
  ]

  function pick<K extends keyof Layer>(key: K): Layer[K] {
    for (const layer of layers) {
      if (layer[key] !== undefined) {
        return layer[key]
      }
    }
    return undefined
  }

  const shadowDatabase = pick('shadowDatabase') ?? DEFAULT_SHADOW_DATABASE
  const mainDatabaseAliases = pick('mainDatabaseAliases') ?? []
  if (configFile !== null && mainAliasConflictsWithShadow(mainDatabaseAliases, shadowDatabase)) {
    issues.push({
      source: 'file',
      key: 'mainDatabaseAliases',
      message: MAIN_ALIAS_SHADOW_CONFLICT,
      file: configFile,
    })
  }
  if (issues.length > 0) {
    throw new SidegresError('CONFIG_INVALID', `Invalid settings:\n${issues.map(issue => `  ${formatIssue(issue)}`).join('\n')}`, {
      details: { issues },
    })
  }

  const explicitDataDir = pick('dataDir')
  const explicitDir = pick('dir')
  const memory = explicitDataDir === MEMORY_DATA_DIR
  const homeDir = memory
    ? join(input.tmpDir ?? tmpdir(), `sidegres-${(input.randomId ?? randomUUID)()}`)
    : explicitDir ?? (explicitDataDir === undefined
      ? join(cwd, DEFAULT_HOME_DIR_NAME)
      : `${explicitDataDir}${DEFAULT_HOME_DIR_NAME}`)

  const seed = pick('seed') ?? null
  const options: ServerOptions = Object.freeze({
    port: pick('port') ?? DEFAULT_PORT,
    hosts: Object.freeze([
      ...pick('hosts') ?? DEFAULT_HOSTS,
    ]),
    mainDatabaseAliases: Object.freeze(mainDatabaseAliases),
    homeDir,
    dataDir: explicitDataDir ?? join(homeDir, 'data'),
    extensions: Object.freeze([
      ...pick('extensions') ?? [],
    ]),
    autoCreateExtension: pick('autoCreateExtension') ?? false,
    synchronousCommit: pick('syncCommit') ?? !memory,
    walFlushIntervalMs: WAL_FLUSH_INTERVAL_MS,
    prisma: Object.freeze({
      shadowDatabase,
      borrowAfterMs: pick('borrowAfterMs') ?? DEFAULT_BORROW_AFTER_MS,
    }),
    lockTimeoutMs: pick('lockTimeoutMs') ?? DEFAULT_LOCK_TIMEOUT_MS,
    maxConnections: pick('maxConnections') ?? DEFAULT_MAX_CONNECTIONS,
    healthFile: pick('healthFile') ?? null,
    logLevel: pick('logLevel') ?? 'info',
    interactive: pick('interactive') ?? input.isTTY ?? false,
    delta: Object.freeze({
      excludeTables: Object.freeze([
        ...pick('excludeTables') ?? [],
      ]),
    }),
    configFile,
    configMtimeMs: pick('configMtimeMs') ?? null,
    configDir: configFile === null
      ? cwd
      : dirname(configFile),
    seed,
    seedAuto: seedAutoFor(flagValues.seedAuto, envValues.seedAuto, seed),
  })
  return {
    options,
    location: { homeDir: explicitDir, dataDir: explicitDataDir },
  }
}

/** Flags, then environment, then config file, then defaults. Throws `CONFIG_INVALID` listing every issue. */
export async function resolveOptions(input: ResolveOptionsInput): Promise<ServerOptions> {
  return (await resolveOptionsWithLocation(input)).options
}
