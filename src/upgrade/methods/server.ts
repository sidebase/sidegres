import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Logger } from '../../logger.ts'
import type { DumpOldContext, DumpOldResult, UpgradeMethod, UpgradeSource } from '../types.ts'
import { spawn } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import process from 'node:process'
import { createInterface } from 'node:readline'
import { z } from 'zod'
import { SidegresError } from '../../errors.ts'
import { errorCode } from '../../home/index.ts'
import { errorMessage } from '../../transfer/sql/apply.ts'
import { runProcess, stageChild } from '../child.ts'
import { dumpOldResultSchema } from '../types.ts'

const CHILD = 'serveOld.mjs'
const STOP_TIMEOUT_MS = 10_000
const VERSION_TIMEOUT_MS = 10_000
const MAX_STDERR = 16 * 1024
const INSTALL_HINT = 'Install the PostgreSQL client tools (e.g. `apt install postgresql-client`, `brew install libpq`), or start over with an empty data directory (loses local data).'

/** Marks an error as raised before anything was touched (`run.ts` keeps its message). */
const UNCHANGED = {
  details: { unchanged: true },
}

const readyLine = z.object({
  port: z.number().int().min(1).max(65_535),
  inventory: dumpOldResultSchema,
})

/** Major of `pg_dump (PostgreSQL) 16.4` style output, or `null`. */
export function parsePgDumpMajor(output: string) {
  const match = /\(PostgreSQL\)\s+(\d+)/.exec(output) ?? /\b(\d+)(?:\.\d+)+/.exec(output)
  return match?.[1] === undefined
    ? null
    : Number(match[1])
}

/** Fails with `UPGRADE_FAILED` unless a `pg_dump` of at least the source major is on the PATH. */
export async function checkPgDump(source: UpgradeSource, logger: Logger, timeoutMs = VERSION_TIMEOUT_MS, signal?: AbortSignal) {
  let output: string
  const timeout = AbortSignal.timeout(timeoutMs)
  try {
    output = (await runProcess('pg_dump', ['--version'], {
      cwd: process.cwd(),
      signal: signal === undefined
        ? timeout
        : AbortSignal.any([signal, timeout]),
      logger,
    })).stdout
  }
  catch (error) {
    if (signal?.aborted) {
      throw new SidegresError('ABORTED', 'The upgrade was aborted', { cause: error })
    }
    if (errorCode(error) === 'ENOENT') {
      throw new SidegresError('UPGRADE_FAILED', `Upgrading from Postgres ${source.major} needs \`pg_dump\` ${source.major} or newer on the PATH. Nothing was changed.\n${INSTALL_HINT}`, UNCHANGED)
    }
    if (errorCode(error) === 'ABORT_ERR') {
      throw new SidegresError('UPGRADE_FAILED', `\`pg_dump --version\` did not finish within ${timeoutMs} ms. Nothing was changed.`, { ...UNCHANGED, cause: error })
    }
    throw new SidegresError('UPGRADE_FAILED', `\`pg_dump --version\` failed: ${errorMessage(error)}. Nothing was changed.`, { ...UNCHANGED, cause: error })
  }
  const major = parsePgDumpMajor(output)
  const required = Number(source.major)
  if (major !== null && Number.isFinite(required) && major < required) {
    throw new SidegresError('UPGRADE_FAILED', `\`pg_dump\` ${major} cannot dump Postgres ${source.major}; version ${source.major} or newer is needed. Nothing was changed.\n${INSTALL_HINT}`, UNCHANGED)
  }
  logger.debug(`Using ${output.trim()}`)
}

interface ServingChild {
  port: number
  inventory: DumpOldResult
  stop: () => Promise<void>
}

/** Starts the staged child and resolves once it prints its port. */
function startChild(script: string, context: DumpOldContext): Promise<ServingChild> {
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [
    script,
    context.packageEntry,
    context.dataDir,
  ], {
    cwd: context.installDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    signal: context.signal,
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-MAX_STDERR)
  })
  const exited = new Promise<void>((resolve) => {
    child.once('close', () => resolve())
  })
  child.stdin.on('error', () => {})

  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null) {
      await exited
      return
    }
    child.stdin.end()
    const timer = setTimeout(() => child.kill('SIGKILL'), STOP_TIMEOUT_MS)
    try {
      await exited
    }
    finally {
      clearTimeout(timer)
    }
  }

  const { promise, resolve, reject } = Promise.withResolvers<ServingChild>()
  function fail(reason: string, cause?: unknown) {
    const output = stderr.trim()
    reject(new SidegresError('UPGRADE_FAILED', `The server for the old data directory ${reason}${output === ''
      ? ''
      : `:\n${output}`}`, { cause }))
  }
  const lines = createInterface({ input: child.stdout })
  lines.once('line', (line) => {
    let parsed: z.infer<typeof readyLine>
    try {
      parsed = readyLine.parse(JSON.parse(line))
    }
    catch (error) {
      fail(`printed an unexpected line: ${line}`, error)
      return
    }
    context.logger.debug(`Old data directory served on 127.0.0.1:${parsed.port}`)
    resolve({ ...parsed, stop })
  })
  child.once('error', error => fail(`could not start: ${error.message}`, error))
  child.once('close', (code, signal) => fail(`exited with ${code === null
    ? `signal ${signal}`
    : `code ${code}`}`))
  return promise.catch(async (error: unknown) => {
    await stop()
    throw error
  })
}

async function dumpWithServer(context: DumpOldContext) {
  await stageChild('tableInventory.mjs', context.installDir)
  const script = await stageChild(CHILD, context.installDir)
  const served = await startChild(script, context)
  try {
    await writeFile(context.dumpFile, '', { flag: 'wx', mode: 0o600 })
    await runProcess('pg_dump', [
      '--host=127.0.0.1',
      `--port=${served.port}`,
      '--username=postgres',
      '--dbname=postgres',
      '--no-password',
      '--inserts',
      '--rows-per-insert=500',
      '--no-owner',
      '--no-privileges',
      `--file=${context.dumpFile}`,
    ], {
      cwd: context.tempDir,
      signal: context.signal,
      logger: context.logger,
      env: { ...process.env, PGCONNECT_TIMEOUT: '10', PGSSLMODE: 'disable' },
    })
    return served.inventory
  }
  finally {
    await served.stop()
  }
}

/** Postgres 16 sources: a child serves the old directory with the old PGlite, the machine's `pg_dump` reads it. */
export const serverMethod: UpgradeMethod = {
  packages: source => [`@electric-sql/pglite@${source.pglite}`],
  preflight: (source, logger, signal) => checkPgDump(source, logger, VERSION_TIMEOUT_MS, signal),
  dump: dumpWithServer,
}
