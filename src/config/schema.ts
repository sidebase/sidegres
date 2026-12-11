import type { SeedAuto, SeedDefinition } from '../seed/define.ts'
import { z } from 'zod'
import { DEFAULT_SHADOW_DATABASE, MAIN_DATABASE_NAME } from '../defaults.ts'
import { isSeedShape } from '../seed/brand.ts'

export const LOG_LEVELS = [
  'silent',
  'error',
  'warn',
  'info',
  'debug',
] as const
export const logLevelSchema = z.enum(LOG_LEVELS)
export type LogLevel = z.infer<typeof logLevelSchema>

export const portSchema = z.number().int().min(0).max(65_535)
export const msSchema = z.number().int().min(0)
export const maxConnectionsSchema = z.number().int().min(1)
export const nonEmptyString = z.string().trim().min(1)
export const shadowDatabaseNameSchema = z.string().min(1).refine(
  name => name !== MAIN_DATABASE_NAME,
  `must differ from the main database "${MAIN_DATABASE_NAME}"`,
).refine(
  name => name !== '.' && name !== '..' && !name.includes('\0') && name.isWellFormed(),
  'expected a database name that can be used in a connection URL',
)
export const shadowDatabaseNameString = nonEmptyString.pipe(shadowDatabaseNameSchema)
export const mainDatabaseAliasesSchema = z.array(
  z.string()
    .refine(name => name.trim() !== '', 'expected a non-blank database name')
    .pipe(shadowDatabaseNameSchema)
    .refine(name => name !== DEFAULT_SHADOW_DATABASE, `"${DEFAULT_SHADOW_DATABASE}" is reserved for Prisma`),
).refine(aliases => new Set(aliases).size === aliases.length, 'expected unique database aliases')

export const MAIN_ALIAS_SHADOW_CONFLICT = 'cannot include the configured Prisma shadow database'

export function mainAliasConflictsWithShadow(aliases: readonly string[] | undefined, shadow: string | false | undefined) {
  return typeof shadow === 'string' && aliases?.includes(shadow) === true
}

const nameList = z.array(nonEmptyString)

/** `sidegres.config.{ts,mjs,js}`. All keys optional; unknown keys fail. */
export const fileConfigSchema = z.strictObject({
  port: portSchema.optional(),
  hosts: nameList.min(1).optional(),
  mainDatabaseAliases: mainDatabaseAliasesSchema.optional(),
  dir: nonEmptyString.optional(),
  /** `memory://` for in-memory. */
  dataDir: nonEmptyString.optional(),
  extensions: nameList.optional(),
  autoCreateExtension: z.boolean().optional(),
  syncCommit: z.boolean().optional(),
  prisma: z.strictObject({
    shadowDatabase: z.union([
      shadowDatabaseNameString,
      z.literal(false),
    ]).optional(),
    borrowAfterMs: msSchema.optional(),
  }).optional(),
  lockTimeoutMs: msSchema.optional(),
  maxConnections: maxConnectionsSchema.optional(),
  healthFile: nonEmptyString.optional(),
  logLevel: logLevelSchema.optional(),
  delta: z.strictObject({
    excludeTables: nameList.optional(),
  }).optional(),
  seed: z.custom<SeedDefinition>(isSeedShape, 'expected a seed definition (defineSeed, localDir, githubRelease)').optional(),
})

export type SidegresConfig = z.input<typeof fileConfigSchema>

const intString = z.string().trim().regex(/^\d+$/, 'expected a non-negative integer').transform(Number)
export const portString = intString.pipe(portSchema)
export const msString = intString.pipe(msSchema)
export const maxConnectionsString = intString.pipe(maxConnectionsSchema)
/** Comma-separated, at least one entry. */
export const listString = z.string()
  .transform(value => value.split(',').map(entry => entry.trim()).filter(entry => entry !== ''))
  .pipe(z.array(z.string()).min(1, 'expected at least one comma-separated value'))
export const envBoolean = z.stringbool({
  truthy: ['true', 'yes', 'on', '1'],
  falsy: ['false', 'no', 'off', '0'],
  case: 'insensitive',
  error: 'expected true/yes/on/1 or false/no/off/0',
})

export const seedAutoString = z.enum(['false', 'if-empty', 'refresh'], 'expected false, if-empty or refresh')
  .transform((value): SeedAuto => value === 'false'
    ? false
    : value)

export interface PrismaOptions {
  readonly shadowDatabase: string | false
  readonly borrowAfterMs: number
}

/** Resolved settings, frozen. */
export interface ServerOptions {
  readonly port: number
  readonly hosts: readonly string[]
  readonly mainDatabaseAliases: readonly string[]
  /** Absolute. */
  readonly homeDir: string
  /** Absolute path or `memory://`. */
  readonly dataDir: string
  readonly extensions: readonly string[]
  readonly autoCreateExtension: boolean
  readonly synchronousCommit: boolean
  readonly walFlushIntervalMs: number
  readonly prisma: PrismaOptions
  readonly lockTimeoutMs: number
  readonly maxConnections: number
  /** Absolute path or `null`. */
  readonly healthFile: string | null
  readonly logLevel: LogLevel
  readonly interactive: boolean
  readonly delta: { readonly excludeTables: readonly string[] }
  /** Absolute path of the loaded config file, `null` if none. */
  readonly configFile: string | null
  /** mtime of `configFile` when it was loaded; a later change makes seed commands warn. */
  readonly configMtimeMs: number | null
  /** Directory of `configFile`, else the working directory. Seed paths and `after` resolve against it. */
  readonly configDir: string
  /** By reference (holds functions), not frozen. */
  readonly seed: SeedDefinition | null
  /** `--seed` / `--no-seed` / `SIDEGRES_SEED_AUTO`; `null` = `seed.auto`. */
  readonly seedAuto: SeedAuto | null
}

export function defineConfig(config: SidegresConfig): SidegresConfig {
  return config
}
