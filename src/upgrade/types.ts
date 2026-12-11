import type { Logger } from '../logger.ts'
import { z } from 'zod'

/** `wasm`: the old PGlite's `pglite-tools` dump in a child. `server`: a child serves the old directory, the machine's `pg_dump` reads it. */
export type DumpMethod = 'wasm' | 'server'

export interface UpgradeSource {
  /** From `PG_VERSION`. */
  major: string
  /** Exact old `@electric-sql/pglite` version. */
  pglite: string
  /** Exact old `@electric-sql/pglite-tools` version, `null` when none matches. */
  tools: string | null
  method: DumpMethod
}

export interface InstallOldContext {
  /** Empty directory; the installer writes `package.json` and `node_modules/` into it. */
  installDir: string
  /** Exact specifiers, e.g. `@electric-sql/pglite@0.4.6`. */
  packages: string[]
  logger: Logger
  signal: AbortSignal
}

export type InstallOld = (context: InstallOldContext) => Promise<void>

export interface DumpOldContext {
  source: UpgradeSource
  /**
   * Directory with the installed old packages (`node_modules/`). Bare imports resolve from the importing file, not from
   * `cwd`: stage the child script into this directory with `stageChild` so it imports the old versions.
   */
  installDir: string
  /** Copy of the old data directory inside the temp directory; free to modify. The original is never passed. */
  dataDir: string
  /** Where the dump must be written (plain SQL, `--inserts`, no owner, no privileges). Does not exist yet. */
  dumpFile: string
  /** Temp directory of this upgrade run (holds `installDir`, `dataDir`, `dumpFile`); removed afterwards. */
  tempDir: string
  /** Absolute path of this package's entry (`dist/index.mjs`, or `src/index.ts` from source); import it by this path, it is not staged. */
  packageEntry: string
  logger: Logger
  signal: AbortSignal
}

export const dumpOldResultSchema = z.object({
  tableCount: z.number().int().nonnegative(),
  rowCount: z.number().int().nonnegative(),
  tableDigest: z.string().regex(/^[a-f0-9]{64}$/),
})

export type DumpOldResult = z.infer<typeof dumpOldResultSchema>

/** Must write `dumpFile` or throw. Any error before the data directory is moved becomes `UPGRADE_FAILED`. */
export type DumpOld = (context: DumpOldContext) => Promise<DumpOldResult>

export interface UpgradeMethod {
  /** Package specifiers to install for this source. */
  packages: (source: UpgradeSource) => string[]
  /** Runs before anything is installed or moved, e.g. checks for local tools; throws `UPGRADE_FAILED` with a hint. */
  preflight?: (source: UpgradeSource, logger: Logger, signal: AbortSignal) => Promise<void>
  dump: DumpOld
}

export interface UpgradeResult {
  fromMajor: string
  toMajor: string
  source: UpgradeSource
  dataDir: string
  /** The original data directory; can be deleted once the upgraded one is verified. */
  backupDir: string
  sourceTableCount: number
  sourceRowCount: number
  tableCount: number
  rowCount: number
  statementCount: number
  /** Failing `SET` / `set_config` statements of the dump preamble that were skipped. */
  skippedSettings: number
  durationMs: number
}
