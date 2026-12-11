import process from 'node:process'
import { z } from 'zod'
import { adoptForeignError, asDiskFull, asPermissionDenied, describeError, EngineDisposalError, SidegresError } from '../errors.ts'
import { afterOutputTail } from '../seed/after.ts'
import { appliedDetailsSchema } from '../seed/schemas.ts'
import { escapeControl } from './ui/format.ts'

/** Exit code per error code, documented in `docs/cli.md#exit-codes`. Unlisted codes exit 1. */
export const EXIT_CODES: Readonly<Record<string, number>> = Object.freeze({
  CONFIG_INVALID: 2,
  EXTENSION_UNKNOWN: 2,
  USAGE: 2,
  NAME_INVALID: 2,
  HOME_IN_USE: 3,
  PG_MAJOR_MISMATCH: 4,
  PORT_IN_USE: 5,
  STOP_TIMEOUT: 6,
  STOP_FAILED: 6,
  TARGET_MISMATCH: 2,
  FILE_EXISTS: 7,
  SNAPSHOT_EXISTS: 7,
  BASELINE_NOT_FOUND: 8,
  SNAPSHOT_NOT_FOUND: 8,
  SNAPSHOT_CHANGED: 8,
  SCHEMA_MISMATCH: 9,
  BUSY: 10,
  FILE_NOT_FOUND: 11,
  SCRIPT_UNSUPPORTED: 12,
  IMPORT_FAILED: 13,
  CAPTURE_ACTIVE: 14,
  CAPTURE_NOT_ACTIVE: 15,
  UPGRADE_UNSUPPORTED: 17,
  UPGRADE_FAILED: 18,
  SEED_NOT_CONFIGURED: 2,
  SEED_PARAM_INVALID: 2,
  SEED_REQUIREMENT_MISSING: 2,
  SEED_NO_REFRESH: 2,
  SEED_NO_VERIFY: 2,
  SEED_DATA_PRESENT: 2,
  SEED_NOT_SEEDED: 8,
  SEED_SOURCE_UNAVAILABLE: 19,
  SEED_MANIFEST_INVALID: 19,
  SEED_CHECKSUM_MISMATCH: 19,
  SEED_VERSION_MISMATCH: 19,
  SEED_FAILED: 20,
  SEED_VERIFY_FAILED: 20,
  SEED_SCHEMA_CHANGED: 20,
  SEED_HOOK_TIMEOUT: 20,
  UPGRADE_NOT_NEEDED: 0,
  PGLITE_START_FAILED: 1,
  NOT_RUNNING: 1,
  EXPORT_FAILED: 1,
  REGISTRY_UNSAFE: 1,
  CONTROL_VERSION: 1,
  CONTROL_INVALID: 1,
  CONTROL_TIMEOUT: 1,
  INTERNAL_ERROR: 1,
  SOCKET_PATH_TOO_LONG: 1,
  DISK_FULL: 1,
  PERMISSION_DENIED: 1,
  DATA_DIR_DAMAGED: 1,
  STARTUP_SETTING_FAILED: 1,
  SESSION_RESTORE_FAILED: 1,
})

export function exitCodeFor(code: string) {
  return EXIT_CODES[code] ?? 1
}

const rollbackFailed = z.object({
  rolledBack: z.literal(false),
})

const homeInUseDetails = z.object({
  pid: z.number().optional(),
  mode: z.string().optional(),
  guard: z.string().optional(),
  dataDir: z.string().optional(),
})

const detachedDetails = z.object({
  detached: z.literal(true),
})

const restoredDetails = z.object({
  restored: z.literal(true),
})

const resultDetails = z.object({
  phase: z.literal('refresh-result'),
})

export function errorHint(error: SidegresError): string | null {
  switch (error.code) {
    case 'CONFIG_INVALID':
      return 'fix the settings above (flag, environment variable or config file key)'
    case 'PORT_IN_USE':
      return 'stop the other process or pick another port with --port (0 = any free port)'
    case 'PG_MAJOR_MISMATCH':
      return 'upgrading keeps a backup of the original data directory'
    case 'UPGRADE_UNSUPPORTED':
      return 'pass --from-pglite <version> with the PGlite version that created the data directory'
    case 'UPGRADE_FAILED':
      return rollbackFailed.safeParse(error.details).success
        ? null
        : 'the original data directory is unchanged; fix the cause above and run the upgrade again'
    case 'SEED_NOT_CONFIGURED':
      return 'add a seed to sidegres.config.ts (seed: defineSeed(…) or githubRelease(…))'
    case 'SEED_NOT_SEEDED':
      // Replaced data: the message already names seed and reset.
      return detachedDetails.safeParse(error.details).success
        ? null
        : 'run `sidegres seed` first'
    case 'SEED_CHECKSUM_MISMATCH':
      return 'a seed file does not match its manifest sha256; a release asset changed or a local file was edited. Fix the manifest, or run `sidegres seed prune --all` to download again'
    case 'SEED_FAILED':
      if (appliedDetailsSchema.safeParse(error.details).success) {
        return resultDetails.safeParse(error.details).success
          ? 'the refresh was applied; run `sidegres seed status` to see the seed'
          : 'the refresh was applied; its seed state could not be saved'
      }
      return restoredDetails.safeParse(error.details).success
        ? 'fix the cause and run `sidegres seed refresh`'
        : 'the live data is unchanged'
    case 'SEED_VERIFY_FAILED':
      return 'the live data is unchanged'
    case 'SEED_HOOK_TIMEOUT':
      return restoredDetails.safeParse(error.details).success
        ? 'the data is @seed without refresh'
        : 'the live data is unchanged'
    case 'SEED_SCHEMA_CHANGED':
      // Seeding this release again would fail the same way: point to a newer one.
      return restoredDetails.safeParse(error.details).success
        ? 'the data is @seed without refresh; seed a newer release that matches your migrations'
        : 'the live data is unchanged; seed a newer release that matches your migrations'
    case 'HOME_IN_USE': {
      const details = homeInUseDetails.safeParse(error.details)
      const { pid, mode, guard, dataDir } = details.success
        ? details.data
        : {}
      switch (mode) {
        case 'server':
          return dataDir === undefined
            ? `stop it with \`sidegres stop\` (pid ${pid}) or use another --dir`
            : `stop the sidegres server (pid ${pid}) or use another --data-dir`
        case 'offline':
          return `a sidegres command (pid ${pid}) is working on the data directory; wait for it to finish`
        case 'legacy':
          return `the predecessor server (pid ${pid}) still uses the data directory; stop it first`
        case 'takeover':
          return guard === undefined
            ? 'retry; if it keeps failing, remove server.json.takeover in the home directory'
            : `remove ${guard} and retry`
        default:
          return null
      }
    }
    default:
      return null
  }
}

const schemaMismatchDetails = z.object({
  onlyInBaseline: z.array(z.string()),
  onlyInCurrent: z.array(z.string()),
})

const MAX_DETAIL_LINES = 20
const COLUMN_LINE = /^([^:]+):(.+):(not null|null):(.*)$/
const PK_LINE = /^([^:]+):pk\((.*)\)$/

/** A schema fingerprint line (`schema.table.column:type:nullability:default` or `schema.table:pk(cols)`) for people. */
export function describeFingerprintLine(line: string) {
  const column = COLUMN_LINE.exec(line)
  if (column !== null) {
    const [, name = '', type = '', nullability = '', defaultValue = ''] = column
    return [
      name,
      type,
      nullability === 'not null'
        ? 'not null'
        : '',
      defaultValue === ''
        ? ''
        : `default ${defaultValue}`,
    ]
      .filter(part => part !== '')
      .join(' ')
  }
  const pk = PK_LINE.exec(line)
  return pk === null
    ? line
    : `${pk[1]} primary key (${pk[2]})`
}

/** Indented lines listing what the details name, capped at `MAX_DETAIL_LINES`. */
function detailLines(error: SidegresError): string[] {
  if (error.code === 'SEED_FAILED')
    return afterOutputTail(error).map(line => `  | ${escapeControl(line)}`)
  if (error.code !== 'SCHEMA_MISMATCH') {
    return []
  }
  const details = schemaMismatchDetails.safeParse(error.details)
  if (!details.success) {
    return []
  }
  const all = [
    ...details.data.onlyInBaseline.map(line => `  only in baseline: ${describeFingerprintLine(line)}`),
    ...details.data.onlyInCurrent.map(line => `  only in current:  ${describeFingerprintLine(line)}`),
  ]
  return all.length <= MAX_DETAIL_LINES
    ? all
    : [
        ...all.slice(0, MAX_DETAIL_LINES - 1),
        `  … ${all.length - MAX_DETAIL_LINES + 1} more`,
      ]
}

/** `error <CODE>: <message>`, further message lines indented, detail lines, then a fix line where one applies. */
export function formatError(thrown: unknown): { lines: string[], exitCode: number } {
  const adopted = adoptForeignError(thrown)
  const error = asDiskFull(adopted) ?? asPermissionDenied(adopted) ?? adopted
  if (!(error instanceof SidegresError)) {
    return {
      lines: [`error: ${describeError(error)}`],
      exitCode: 1,
    }
  }
  const [first = '', ...rest] = error.message.split('\n').map(escapeControl)
  const lines = [
    `error ${error.code}: ${first}`,
    ...rest.map(line => line.startsWith('  ')
      ? line
      : `  ${line}`),
    ...detailLines(error),
  ]
  const fix = errorHint(error)
  if (fix !== null) {
    lines.push(`  ${fix}`)
  }
  return {
    lines,
    exitCode: exitCodeFor(error.code),
  }
}

export interface ExitIo {
  stderr: { write: (chunk: string) => unknown }
  exit: (code: number) => void
  /** Ends the process at once: an engine that could not be closed keeps it alive. */
  exitNow?: (code: number) => void
}

/** Whether the error, or one of its causes, left a PGlite engine behind that could not be closed. */
function leftEngineBehind(error: unknown) {
  for (let current = error, depth = 0; current instanceof Error && depth < 10; current = current.cause, depth++) {
    if (current instanceof EngineDisposalError)
      return true
  }
  return false
}

/** Runs a command; a thrown error is printed on stderr and mapped to its exit code. */
export async function runCommand(fn: () => Promise<void>, io: ExitIo = {
  stderr: process.stderr,
  exit: (code) => {
    process.exitCode = code
  },
  // After stdout, then stderr, is written out.
  exitNow: code => process.stdout.write('', () => process.stderr.write('', () => process.exit(code))),
}) {
  try {
    await fn()
  }
  catch (error) {
    const { lines, exitCode } = formatError(error)
    io.stderr.write(`${lines.join('\n')}\n`)
    io.exit(exitCode)
    if (leftEngineBehind(error))
      io.exitNow?.(exitCode)
  }
}
