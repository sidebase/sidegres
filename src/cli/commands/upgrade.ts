import type { Logger } from '../../logger.ts'
import type { TransferProgress } from '../../transfer/index.ts'
import type { UpgradeResult } from '../../upgrade/index.ts'
import type { TransferIo } from '../transfer.ts'
import { logLevelSchema } from '../../config/index.ts'
import { resolveServerDirs } from '../../createServer.ts'
import { PG_MAJOR } from '../../database/index.ts'
import { MEMORY_DATA_DIR } from '../../defaults.ts'
import { SidegresError } from '../../errors.ts'
import { canonicalPath } from '../../home/index.ts'
import { runUpgrade } from '../../upgrade/index.ts'
import { resolveOfflineTarget } from '../target.ts'
import { defaultTransferIo, showTarget } from '../transfer.ts'
import { formatDuration } from '../ui/info.ts'
import { createCliLogger } from '../ui/logger.ts'

function phaseLabel(progress: TransferProgress) {
  switch (progress.phase) {
    case 'install':
      return `installing ${progress.detail ?? 'the old PGlite'}`
    case 'copy':
      return 'copying the old data directory'
    case 'dump':
      return 'dumping the old database'
    case 'restore':
      return `restoring into Postgres ${PG_MAJOR}`
    case 'verify':
      return 'verifying new database'
    default:
      return progress.phase
  }
}

function counts(tables: number, rows: number) {
  return `${tables} tables, ${rows} rows`
}

export function renderUpgradeResult(result: UpgradeResult): string[] {
  const lines = [
    `upgraded Postgres ${result.fromMajor} → ${result.toMajor} in ${formatDuration(result.durationMs)}`,
    `  data        ${result.dataDir}`,
    `  before      ${counts(result.sourceTableCount, result.sourceRowCount)}`,
    `  after       ${counts(result.tableCount, result.rowCount)}`,
  ]
  if (result.skippedSettings > 0) {
    lines.push(`  skipped     ${result.skippedSettings} settings this Postgres does not know`)
  }
  lines.push(
    `  backup      ${result.backupDir}`,
    '',
    'Delete the backup once the upgraded database works.',
  )
  return lines
}

function fromPglite(args: Record<string, unknown>) {
  const value = args['from-pglite']
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== 'string' || value === '') {
    throw new SidegresError('USAGE', '--from-pglite needs a version, e.g. --from-pglite 0.2.13')
  }
  return value
}

/** Library `info` lines repeat the summary: shown only at debug level. */
function quietInfo(logger: Logger): Logger {
  return { ...logger, info: logger.debug }
}

export interface UpgradeDeps {
  run?: typeof runUpgrade
}

export async function upgradeCommandRun(args: Record<string, unknown>, io: TransferIo = defaultTransferIo, deps: UpgradeDeps = {}) {
  const version = fromPglite(args)
  const target = await resolveOfflineTarget(args, undefined, io.cwd)
  const level = logLevelSchema.safeParse(target.logLevel)
  const logger = createCliLogger({
    level: level.success
      ? level.data
      : 'info',
    tty: false,
    noColor: true,
    stdout: io.stderr,
    stderr: io.stderr,
  })
  const { homeDir, dataDir } = resolveServerDirs({ dir: target.homeDir, dataDir: target.offline.dataDir })
  const canonicalData = dataDir === MEMORY_DATA_DIR
    ? dataDir
    : await canonicalPath(dataDir)
  showTarget(io, `${canonicalData} (offline home ${await canonicalPath(homeDir)})`)
  const controller = new AbortController()
  const unsubscribe = io.onInterrupt(() => {
    io.stderr.write('interrupted; stopping the upgrade\n')
    controller.abort()
  })
  let result: UpgradeResult
  try {
    result = await (deps.run ?? runUpgrade)({ homeDir, dataDir, pgMajor: PG_MAJOR }, {
      ...(version === undefined
        ? {}
        : { fromPglite: version }),
      extensions: target.offline.extensions ?? [],
      syncCommit: target.offline.syncCommit,
      logger: quietInfo(logger),
      signal: controller.signal,
      onProgress: progress => io.stderr.write(`  ${phaseLabel(progress)}\n`),
    })
  }
  catch (error) {
    if (error instanceof SidegresError && error.code === 'UPGRADE_NOT_NEEDED') {
      io.stdout.write(`note: ${error.message}\n`)
      return
    }
    throw error
  }
  finally {
    unsubscribe()
  }
  io.stdout.write(`${renderUpgradeResult(result).join('\n')}\n`)
}
