import type { Buffer } from 'node:buffer'
import type { Scope } from '../../bench/verify/process.ts'
import type { Logger, SidegresServer } from '../../src/index.ts'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { appendFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { format, parseArgs } from 'node:util'
import { createScope } from '../../bench/verify/process.ts'
import { openTarget } from '../../bench/verify/targets.ts'
import { createServer } from '../../src/index.ts'

/** `pnpm test:prisma [--only v6-engine,v7] [--docker]`: fresh in-memory servers per fixture, then its scenario. */

interface Fixture {
  name: string
  dir: string
  script: string
  experimental: boolean
}

const requiredWorkflowSteps = [
  'migrate_deploy',
  'migrate_dev_shadow',
  'migrate_reset',
  'db_push_force_reset',
  'borrow_prisma_extension_lookup',
  'borrow_disabled_by_default',
]

/** The running fixture process, for the signal handlers: children run detached and do not get Ctrl-C. */
interface Active {
  pid: number | null
  container: string | null
}

interface CommandSpec {
  command: string
  args: string[]
  cwd: string
  container: string | null
}

interface StepRow {
  fixture: string
  step: string
  result: 'ok' | 'fail' | 'skip'
  ms: number
  detail: string
}

type FixtureServer = Pick<SidegresServer, 'url' | 'pgVersion' | 'close'> & { shadowUrl: string | null }

const FIXTURES: Fixture[] = [
  {
    name: 'v6-engine',
    dir: 'v6',
    script: 'scenario:engine',
    experimental: false,
  },
  {
    name: 'v6-adapter',
    dir: 'v6',
    script: 'scenario:adapter',
    experimental: false,
  },
  {
    name: 'v7',
    dir: 'v7',
    script: 'scenario',
    experimental: false,
  },
  {
    name: 'v8',
    dir: 'v8',
    script: 'scenario',
    experimental: true,
  },
]
const FIXTURE_TIMEOUT_MS = 15 * 60_000
const DOCKER_IMAGE = 'node:24'
const DOCKER_HOME = '/cache'
/** Writable for any user, unlike `/`. */
const DOCKER_WORK = '/tmp/work'
const CONNECT_TIMEOUT_S = 30
const CLIENT_TOOL_TIMEOUT_MS = 120_000
const STEP_LINE = /^(\S+) (ok|fail) (\d+)(?: (.*))?$/

const here = import.meta.dirname
const runDir = join(here, '..', '.tmp', 'prisma-run')
const dockerHome = join(runDir, 'docker-home')

function parseOptions() {
  const { values } = parseArgs({
    options: {
      'only': { type: 'string' },
      'docker': { type: 'boolean', default: false },
      'sidegres-bin': { type: 'string' },
      'auto-create-extension': { type: 'boolean', default: false },
      'log-dir': { type: 'string' },
    },
  })
  const names = values.only?.split(',').map(name => name.trim()).filter(Boolean)
  const unknown = names?.filter(name => !FIXTURES.some(fixture => fixture.name === name)) ?? []
  if (unknown.length > 0) {
    process.stderr.write(`Unknown fixture(s): ${unknown.join(', ')}. Known: ${FIXTURES.map(f => f.name).join(', ')}\n`)
    process.exit(2)
  }
  return {
    fixtures: names
      ? FIXTURES.filter(fixture => names.includes(fixture.name))
      : FIXTURES,
    docker: values.docker,
    binary: values['sidegres-bin'] ?? (values['auto-create-extension']
      ? join(here, '../../dist/cli/main.mjs')
      : undefined),
    autoCreateExtension: values['auto-create-extension'],
    logDir: resolve(values['log-dir'] ?? join(runDir, 'logs')),
  }
}

function fileLogger(file: string): Logger {
  // Synchronous: the scenario counts borrow lines in this file right after the query.
  const write = (level: string) => (message: string, ...args: unknown[]) => {
    appendFileSync(file, `${new Date().toISOString()} ${level} ${format(message, ...args)}\n`)
  }
  return {
    debug: () => {},
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
  }
}

async function startServers(fixture: Fixture, options: ReturnType<typeof parseOptions>, scope: Scope) {
  const base = {
    port: 0,
    hosts: ['127.0.0.1'],
    dataDir: 'memory://',
    extensions: ['pg_trgm'],
  }
  async function start(compatibility: boolean): Promise<{ server: FixtureServer, log: string }> {
    const label = compatibility
      ? `${fixture.name}.borrow`
      : fixture.name
    const log = join(scope.logDir, options.binary === undefined
      ? `${label}.server.log`
      : `${label}-server.log`)
    writeFileSync(log, '')
    if (options.binary === undefined) {
      const server = await createServer({
        ...base,
        prisma: compatibility
          ? { borrowAfterMs: 1_000 }
          : undefined,
        logger: fileLogger(log),
      })
      return { server, log }
    }
    const dir = mkdtempSync(join(runDir, `${label}-`))
    try {
      const target = await openTarget(scope, {
        label,
        kind: 'sidegres',
        binary: resolve(options.binary),
        sync: true,
        useDiskCommitDefault: true,
        autoCreateExtension: options.autoCreateExtension,
        borrowAfterMs: compatibility ? 1_000 : undefined,
      }, dir, label)
      return {
        log: target.serverLogFile ?? log,
        server: {
          url: target.url,
          pgVersion: target.version,
          shadowUrl: target.shadowUrl ?? null,
          async close() {
            try {
              await target.dispose()
            }
            finally {
              await rm(dir, { recursive: true, force: true })
            }
          },
        },
      }
    }
    catch (error) {
      await rm(dir, { recursive: true, force: true })
      throw error
    }
  }
  const { server: main } = await start(false)
  try {
    const { server: borrow, log: borrowLog } = await start(true)
    return { main, borrow, borrowLog }
  }
  catch (error) {
    await main.close()
    throw error
  }
}

/**
 * The servers listen on 127.0.0.1 only; `localhost` may resolve to ::1 first, inside a container too.
 * `connect_timeout`: a shadow instance boots slower under load than the Prisma 6 engine's default 5 s.
 */
function fixtureUrl(url: string) {
  const parsed = new URL(url.replace('@localhost:', '@127.0.0.1:'))
  parsed.searchParams.set('connect_timeout', String(CONNECT_TIMEOUT_S))
  return parsed.toString()
}

function scenarioEnv(main: FixtureServer, borrow: FixtureServer, borrowLog: string, autoCreateExtension: boolean) {
  return {
    DATABASE_URL: fixtureUrl(main.url),
    SHADOW_DATABASE_URL: fixtureUrl(main.shadowUrl ?? ''),
    BORROW_DATABASE_URL: fixtureUrl(borrow.url),
    SIDEGRES_BORROW_LOG: borrowLog,
    SIDEGRES_PRISMA_FIXTURE: autoCreateExtension ? 'auto-create' : 'migration',
    DO_NOT_TRACK: '1',
    PRISMA_DISABLE_TELEMETRY: '1',
    CHECKPOINT_DISABLE: '1',
  }
}

function pnpmVersion() {
  return execFileSync('pnpm', ['--version'], { encoding: 'utf8' }).trim()
}

function hostCommand(fixture: Fixture): CommandSpec {
  const cwd = join(here, fixture.dir)
  // `.modules.yaml` is written at the end of an install, so an interrupted one is repaired.
  const install = existsSync(join(cwd, 'node_modules', '.modules.yaml'))
    ? ''
    : 'pnpm install --frozen-lockfile && '
  return {
    command: 'sh',
    args: ['-c', `${install}pnpm run ${fixture.script}`],
    cwd,
    container: null,
  }
}

/**
 * Run as the host user so a rootful daemon leaves no root-owned files in the cache. Rootless Docker already maps
 * container root to the host user; `--user` there would map to a subordinate uid instead.
 */
function dockerUserArgs() {
  let options: string
  try {
    options = execFileSync('docker', ['info', '--format', '{{json .SecurityOptions}}'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  }
  catch (error) {
    const stderr = typeof error === 'object' && error !== null && 'stderr' in error
      ? String(error.stderr).trim()
      : ''
    process.stderr.write(`test:prisma: docker not reachable (\`docker info\` failed)${stderr
      ? `: ${stderr.split('\n')[0]}`
      : ''}\n`)
    process.exit(2)
  }
  if (options.includes('rootless')) {
    return []
  }
  const { uid, gid } = userInfo()
  return ['--user', `${uid}:${gid}`]
}

function dockerCommand(fixture: Fixture, env: Record<string, string>, pnpm: string, userArgs: string[], logDir: string): CommandSpec {
  const container = `sidegres-prisma-${fixture.name}-${process.pid}`
  const script = [
    'set -e',
    `mkdir -p ${DOCKER_WORK}/test/prisma`,
    `tar -C /src --exclude=node_modules -cf - . | tar -C ${DOCKER_WORK}/test/prisma -xf -`,
    `if [ "$(pnpm --version 2>/dev/null)" != "${pnpm}" ]; then npm install -g --silent pnpm@${pnpm}; fi`,
    `cd ${DOCKER_WORK}/test/prisma/${fixture.dir}`,
    'pnpm install --frozen-lockfile',
    `pnpm run ${fixture.script}`,
  ].join('\n')
  const args = [
    'run',
    '--rm',
    '--name',
    container,
    '--network',
    'host',
    '-v',
    `${here}:/src:ro`,
    '-v',
    `${logDir}:${logDir}:ro`,
    '-v',
    `${dockerHome}:${DOCKER_HOME}`,
    ...userArgs,
    ...Object.entries({
      ...env,
      HOME: DOCKER_HOME,
      NPM_CONFIG_PREFIX: `${DOCKER_HOME}/npm-global`,
      PATH: `${DOCKER_HOME}/npm-global/bin:/usr/local/bin:/usr/bin:/bin`,
    }).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
    DOCKER_IMAGE,
    'sh',
    '-c',
    script,
  ]
  return {
    command: 'docker',
    args,
    cwd: here,
    container,
  }
}

function runFixtureProcess(command: string, args: string[], cwd: string, env: Record<string, string>, logFile: string, active: Active) {
  return new Promise<{ code: number, output: string }>((resolve) => {
    const log = createWriteStream(logFile)
    const child = spawn(command, args, {
      cwd,
      env: {
        ...process.env,
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      // Own process group, so a timeout kills pnpm and everything it started.
      detached: true,
    })
    active.pid = child.pid ?? null
    let output = ''
    const collect = (chunk: Buffer) => {
      output += chunk.toString()
      log.write(chunk)
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    const timer = setTimeout(() => {
      try {
        if (child.pid !== undefined) {
          process.kill(-child.pid, 'SIGKILL')
        }
      }
      catch {
        child.kill('SIGKILL')
      }
    }, FIXTURE_TIMEOUT_MS)
    let settled = false
    const finish = (code: number) => {
      if (settled) {
        return
      }
      settled = true
      active.pid = null
      clearTimeout(timer)
      log.end()
      resolve({ code, output })
    }
    child.on('error', (error) => {
      output += `\n${error.message}`
      finish(1)
    })
    child.on('close', code => finish(code ?? 1))
  })
}

function parseSteps(fixture: Fixture, output: string): StepRow[] {
  const rows: StepRow[] = []
  for (const line of output.split('\n')) {
    const match = STEP_LINE.exec(line.trim())
    if (!match) {
      continue
    }
    const [, step = '', result, ms = '0', detail = ''] = match
    rows.push({
      fixture: fixture.name,
      step,
      result: result === 'ok'
        ? 'ok'
        : 'fail',
      ms: Number(ms),
      detail,
    })
  }
  return rows
}

function runTool(command: string, args: string[]) {
  return new Promise<{ code: number | 'missing', stdout: string, stderr: string }>((resolve) => {
    execFile(command, args, { timeout: CLIENT_TOOL_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error && 'code' in error && error.code === 'ENOENT') {
        resolve({ code: 'missing', stdout, stderr })
        return
      }
      resolve({
        code: error ? 1 : 0,
        stdout,
        stderr,
      })
    })
  })
}

function majorVersion(text: string) {
  const match = /(\d+)(?:\.\d+)*/.exec(text)
  return match?.[1] === undefined
    ? null
    : Number(match[1])
}

/** Why the tool cannot run against this server, or `null` if it can. */
async function toolUnusable(command: string, serverMajor: number | null) {
  const version = await runTool(command, ['--version'])
  if (version.code === 'missing') {
    return `${command} not found on this machine`
  }
  const major = majorVersion(version.stdout)
  if (major !== null && serverMajor !== null && major < serverMajor) {
    return `${command} ${major} is older than the server (Postgres ${serverMajor})`
  }
  return null
}

async function toolStep(fixture: Fixture, serverMajor: number | null, step: string, command: string, args: string[], check: (stdout: string) => string | null): Promise<StepRow> {
  const unusable = await toolUnusable(command, serverMajor)
  if (unusable !== null) {
    return {
      fixture: fixture.name,
      step,
      result: 'skip',
      ms: 0,
      detail: unusable,
    }
  }
  const start = performance.now()
  const result = await runTool(command, args)
  const ms = Math.round(performance.now() - start)
  if (result.code === 'missing') {
    return {
      fixture: fixture.name,
      step,
      result: 'skip',
      ms: 0,
      detail: `${command} not found on this machine`,
    }
  }
  const problem = result.code === 0
    ? check(result.stdout)
    : result.stderr.trim().split('\n').slice(-3).join(' | ')
  return {
    fixture: fixture.name,
    step,
    result: problem === null
      ? 'ok'
      : 'fail',
    ms,
    detail: problem ?? '',
  }
}

/** The spec's client tool steps, run on the host against the main server after the scenario. */
async function clientToolSteps(fixture: Fixture, url: string, serverMajor: number | null) {
  const psql = await toolStep(fixture, serverMajor, 'psql', 'psql', [
    '-X',
    '-At',
    '-d',
    url,
    '-c',
    `SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'`,
  ], (stdout) => {
    const tables = Number(stdout.trim())
    return tables > 0
      ? null
      : `expected public tables, got ${JSON.stringify(stdout.trim())}`
  })
  const dump = await toolStep(fixture, serverMajor, 'pg_dump_inserts', 'pg_dump', [
    '--inserts',
    '--no-owner',
    '--no-privileges',
    '-d',
    url,
  ], stdout => stdout.includes('INSERT INTO')
    ? null
    : 'dump has no INSERT statements')
  return [psql, dump]
}

/** `dockerUser`: extra `docker run` user arguments in Docker mode, `null` on the host. */
async function runFixture(fixture: Fixture, dockerUser: string[] | null, pnpm: string, active: Active, options: ReturnType<typeof parseOptions>, scope: Scope) {
  const label = fixture.experimental
    ? `${fixture.name} (experimental)`
    : fixture.name
  process.stdout.write(`== ${label}${dockerUser ? ' [docker]' : ''}\n`)
  const logFile = join(scope.logDir, `${fixture.name}.log`)
  const { main, borrow, borrowLog } = await startServers(fixture, options, scope)
  let result: { code: number, output: string }
  let container: string | null = null
  let toolRows: StepRow[] = []
  try {
    const env = scenarioEnv(main, borrow, borrowLog, options.autoCreateExtension)
    const spec = dockerUser
      ? dockerCommand(fixture, env, pnpm, dockerUser, scope.logDir)
      : hostCommand(fixture)
    container = spec.container
    active.container = container
    result = await runFixtureProcess(spec.command, spec.args, spec.cwd, env, logFile, active)
    toolRows = await clientToolSteps(fixture, env.DATABASE_URL, majorVersion(main.pgVersion))
  }
  finally {
    if (container) {
      // Removes the container if the timeout killed only the docker client.
      try {
        execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore' })
      }
      catch {}
      active.container = null
    }
    await Promise.allSettled([
      main.close(),
      borrow.close(),
    ])
  }
  const rows = parseSteps(fixture, result.output)
  if (!fixture.experimental && result.code === 0) {
    for (const step of requiredWorkflowSteps) {
      if (!rows.some(row => row.step === step && row.result === 'ok')) {
        rows.push({
          fixture: fixture.name,
          step,
          result: 'fail',
          ms: 0,
          detail: 'required step did not pass',
        })
      }
    }
  }
  if (result.code !== 0 && !rows.some(row => row.result === 'fail')) {
    const tail = result.output.trim().split('\n').slice(-3).join(' | ')
    rows.push({
      fixture: fixture.name,
      step: '(process)',
      result: 'fail',
      ms: 0,
      detail: `exit ${result.code}: ${tail}`,
    })
  }
  rows.push(...toolRows)
  const failed = result.code !== 0 || rows.some(row => row.result === 'fail')
  process.stdout.write(`${label}: ${failed ? 'FAIL' : 'ok'} (log ${logFile})\n`)
  return { fixture, rows, failed }
}

function printTable(rows: StepRow[]) {
  const header = ['fixture', 'step', 'result', 'ms']
  const cells = rows.map(row => [
    row.fixture,
    row.step,
    row.result,
    String(row.ms),
  ])
  const widths = header.map((title, i) => Math.max(title.length, ...cells.map(cell => cell[i]?.length ?? 0)))
  const line = (values: string[]) => values.map((value, i) => i === 3
    ? value.padStart(widths[i] ?? 0)
    : value.padEnd(widths[i] ?? 0)).join('  ')
  process.stdout.write(`\n${line(header)}\n${line(widths.map(width => '-'.repeat(width)))}\n`)
  for (const cell of cells) {
    process.stdout.write(`${line(cell)}\n`)
  }
  for (const row of rows.filter(r => r.result !== 'ok' && r.detail)) {
    process.stdout.write(`\n${row.fixture} / ${row.step}: ${row.detail.slice(0, 400)}\n`)
  }
}

function installSignalHandlers(active: Active, scope: Scope) {
  const stop = (signal: NodeJS.Signals, code: number) => {
    process.stderr.write(`\ntest:prisma: ${signal}, stopping the running fixture\n`)
    if (active.pid !== null) {
      try {
        process.kill(-active.pid, 'SIGKILL')
      }
      catch {}
    }
    if (active.container !== null) {
      try {
        execFileSync('docker', ['rm', '-f', active.container], { stdio: 'ignore' })
      }
      catch {}
    }
    void scope.close().finally(() => process.exit(code))
  }
  process.once('SIGINT', () => stop('SIGINT', 130))
  process.once('SIGTERM', () => stop('SIGTERM', 143))
}

async function main() {
  const options = parseOptions()
  mkdirSync(options.logDir, { recursive: true })
  mkdirSync(dockerHome, { recursive: true })
  const pnpm = pnpmVersion()
  const dockerUser = options.docker
    ? dockerUserArgs()
    : null
  const active: Active = { pid: null, container: null }
  const scope = createScope(options.logDir)
  installSignalHandlers(active, scope)
  const outcomes = []
  try {
    for (const fixture of options.fixtures) {
      outcomes.push(await runFixture(fixture, dockerUser, pnpm, active, options, scope))
    }
  }
  finally {
    await scope.close()
  }
  printTable(outcomes.flatMap(outcome => outcome.rows))
  const failed = outcomes.filter(outcome => outcome.failed)
  const blocking = failed.filter(outcome => !outcome.fixture.experimental)
  process.stdout.write(`\n${outcomes.length - failed.length}/${outcomes.length} fixtures ok`)
  if (failed.length > blocking.length) {
    process.stdout.write(`; experimental failures (not counted): ${failed.filter(o => o.fixture.experimental).map(o => o.fixture.name).join(', ')}`)
  }
  process.stdout.write('\n')
  process.exitCode = blocking.length > 0
    ? 1
    : 0
}

main().catch((error: unknown) => {
  process.stderr.write(`test:prisma: ${error instanceof Error
    ? error.stack ?? error.message
    : String(error)}\n`)
  process.exitCode = 1
})
