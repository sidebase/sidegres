import type { ConfigFlags, LogLevel, ServerOptions } from '../../config/index.ts'
import type { InternalCreateServerOptions, InternalSidegresServer } from '../../createServer.ts'
import type { Logger } from '../../logger.ts'
import type { SeedStartupResult } from '../../seed/index.ts'
import type { StartScreen } from '../interactive.ts'
import type { BannerInfo } from '../ui/banner.ts'
import process from 'node:process'
import { z } from 'zod'
import { resolveOptions } from '../../config/index.ts'
import { createServer } from '../../createServer.ts'
import { MEMORY_DATA_DIR } from '../../defaults.ts'
import { SidegresError } from '../../errors.ts'
import { readPgMajor } from '../../home/pgVersion.ts'
import { TOOL_VERSION } from '../../version.ts'
import { isInteractive, keysCursorControl, keysOffNote, startInteractive } from '../interactive.ts'
import { installShutdown, quitRequest } from '../shutdown.ts'
import { createStartSeedUi, seedBannerInfo, seedBannerValue, startQuestion, startSeedResultBlock } from '../startSeed.ts'
import { BAR, renderBlock } from '../tui/guide.ts'
import { frameRows, renderStartOutput, renderStartScreen } from '../ui/banner.ts'
import { renderStatusRows } from '../ui/info.ts'
import { createCliLogger } from '../ui/logger.ts'
import { shouldShowSplash } from '../ui/splashGate.ts'

const optionalString = z.string().optional()
const optionalBoolean = z.boolean().optional()
const flagsSchema = z.object({
  port: optionalString,
  host: optionalString,
  dir: optionalString,
  dataDir: optionalString,
  config: optionalString,
  logLevel: optionalString,
  debug: optionalBoolean,
  memory: optionalBoolean,
  lockTimeout: optionalString,
  maxConnections: optionalString,
  extension: optionalString,
  autoCreateExtension: optionalBoolean,
  syncCommit: optionalBoolean,
  borrowMs: optionalString,
  shadowDatabase: optionalString,
  shadow: optionalBoolean,
  healthFile: optionalString,
  interactive: optionalBoolean,
  seed: optionalBoolean,
})

/** citty args (kebab keys) to `ConfigFlags`; a string flag given without value counts as given. */
export function toConfigFlags(args: Record<string, unknown>): ConfigFlags {
  return flagsSchema.parse({
    port: args.port,
    host: args.host,
    dir: args.dir,
    dataDir: args['data-dir'],
    config: args.config,
    logLevel: args['log-level'],
    debug: args.debug,
    memory: args.memory,
    lockTimeout: args['lock-timeout'],
    maxConnections: args['max-connections'],
    extension: args.extension,
    autoCreateExtension: args['auto-create-extension'],
    syncCommit: args['sync-commit'],
    borrowMs: args['borrow-ms'],
    shadowDatabase: args['shadow-database'],
    shadow: args.shadow,
    healthFile: args['health-file'],
    interactive: args.interactive,
    seed: args.seed,
  })
}

export function toCreateServerOptions(options: ServerOptions, logger: Logger): InternalCreateServerOptions {
  return {
    port: options.port,
    hosts: [...options.hosts],
    mainDatabaseAliases: options.mainDatabaseAliases,
    dir: options.dataDir === MEMORY_DATA_DIR
      ? undefined
      : options.homeDir,
    dataDir: options.dataDir,
    extensions: [...options.extensions],
    autoCreateExtension: options.autoCreateExtension,
    syncCommit: options.synchronousCommit,
    prisma: {
      shadowDatabase: options.prisma.shadowDatabase,
      borrowAfterMs: options.prisma.borrowAfterMs,
    },
    lockTimeoutMs: options.lockTimeoutMs,
    maxConnections: options.maxConnections,
    delta: {
      excludeTables: [...options.delta.excludeTables],
    },
    healthFile: options.healthFile ?? undefined,
    configDir: options.configDir,
    ...(options.configFile === null
      ? {}
      : { configFile: options.configFile }),
    ...(options.configMtimeMs === null
      ? {}
      : { configMtimeMs: options.configMtimeMs }),
    ...(options.seed === null
      ? {}
      : { seed: options.seed }),
    ...(options.seedAuto === null
      ? {}
      : { seedAuto: options.seedAuto }),
    logger,
  }
}

const SHELL_SAFE = /^[\w./:@%+=,-]+$/

function shellQuote(value: string) {
  return SHELL_SAFE.test(value)
    ? value
    : `'${value.replaceAll('\'', '\'\\\'\'')}'`
}

type UpgradeFlags = Pick<ConfigFlags, 'dir' | 'dataDir' | 'config' | 'extension'>

export function upgradeCommandFor(flags: UpgradeFlags) {
  const parts = ['sidegres', 'upgrade']
  const given: Array<[string, string | undefined]> = [
    ['--dir', flags.dir],
    ['--data-dir', flags.dataDir],
    ['--config', flags.config],
    ['--extension', flags.extension],
  ]
  for (const [flag, value] of given) {
    if (value !== undefined && value !== '') {
      parts.push(flag, shellQuote(value))
    }
  }
  return parts.join(' ')
}

const detailsRecord = z.record(z.string(), z.unknown())

/** Names the exact upgrade command in a `PG_MAJOR_MISMATCH`. */
export function withUpgradeCommand(error: unknown, flags: UpgradeFlags) {
  if (!(error instanceof SidegresError) || error.code !== 'PG_MAJOR_MISMATCH') {
    return error
  }
  const command = upgradeCommandFor(flags)
  const details = detailsRecord.safeParse(error.details)
  return new SidegresError(error.code, error.message.replace('`sidegres upgrade`', `\`${command}\``), {
    cause: error,
    details: {
      ...(details.success
        ? details.data
        : {}),
      // Machine-readable for control and JSON clients.
      upgradeCommand: command,
    },
  })
}

/** Rows a guided prompt needs: the seed menu header (up to 8 rows), 5 fixed rows and a few choices. */
export const FRAMED_MIN_ROWS = 16

/**
 * `framed`: the start screen in the guide frame, like every flow (interactive, not silent, tall enough); otherwise the plain banner, stable for scripts.
 * `seedFrame`: only before the framed start screen, the startup seed draws a spinner and ends with a result block (a refused question is then shown, not logged); otherwise it logs as before.
 */
export function startLayout(options: { interactive: boolean, logLevel: LogLevel, stderrTty: boolean, rows?: number }) {
  const framed = options.interactive && options.logLevel !== 'silent' && (options.rows ?? FRAMED_MIN_ROWS) >= FRAMED_MIN_ROWS
  return { framed, seedFrame: framed && options.stderrTty }
}

/**
 * Where the startup seed hint goes when no seed block shows it: below the plain banner, as before; above the framed start
 * screen, which must stay the last output for its live updates.
 */
export function seedHintPlacement(options: { framed: boolean, seedBlock: boolean, seedStartup: SeedStartupResult | null }) {
  const startup = options.seedStartup
  if (options.seedBlock || startup?.action !== 'hint' || startup.message === undefined)
    return null
  return { message: startup.message, beforeScreen: options.framed }
}

export async function start(args: Record<string, unknown>) {
  const env = process.env
  const stdoutTty = process.stdout.isTTY === true
  const stdinTty = process.stdin.isTTY === true
  const noColor = (env.NO_COLOR ?? '') !== ''
  const flags = toConfigFlags(args)
  const options = await resolveOptions({
    flags,
    env,
    cwd: process.cwd(),
    isTTY: stdoutTty && stdinTty,
  })
  const showSplash = shouldShowSplash({
    splash: optionalBoolean.parse(args.splash),
    env,
    stdoutTty,
    stdinTty,
    logLevel: options.logLevel,
  })
  const splashUi = showSplash
    ? await import('../ui/splash.ts')
    : null
  const hold = splashUi?.createOutputHold() ?? null
  let wrapLogs = false
  const logger = createCliLogger({
    level: options.logLevel,
    tty: stdoutTty,
    noColor,
    stdout: hold?.wrap(process.stdout),
    stderr: hold?.wrap(process.stderr),
    stderrSeparate: process.stderr.isTTY !== true,
    // Only the framed screen wraps log lines; the plain output keeps each record on one line.
    columns: () => wrapLogs
      ? process.stdout.columns
      : undefined,
  })
  const shutdown = installShutdown({ logger })
  // After the signal handlers, so Ctrl+C never leaves the cursor hidden.
  const splash = splashUi === null || hold === null
    ? null
    : splashUi.startSplash({
        output: process.stdout,
        env,
        color: stdoutTty && !noColor,
        hold,
        input: process.stdin,
        onInterrupt: () => shutdown.request('SIGINT received', { signal: 'SIGINT' }),
      })
  // initdb can block the event loop before the splash timer runs.
  if (options.dataDir === MEMORY_DATA_DIR) {
    splash?.show()
  }
  else if (splash !== null) {
    void readPgMajor(options.dataDir).then((major) => {
      if (major === null) {
        splash.show()
      }
    }, () => {})
  }
  const keysWanted = {
    interactive: options.interactive,
    stdinTty,
    stdoutTty,
    cursorControl: keysCursorControl(env.TERM),
  }
  const interactive = isInteractive(keysWanted)
  const { framed, seedFrame } = startLayout({
    interactive,
    logLevel: options.logLevel,
    stderrTty: process.stderr.isTTY === true,
    rows: process.stdout.rows,
  })
  wrapLogs = framed
  const seedUi = createStartSeedUi({
    output: process.stdout,
    progress: process.stderr,
    tty: stdoutTty && stdinTty,
    signal: shutdown.signal,
    handOff: () => {
      splash?.stop()
      hold?.release()
    },
    confirm: startQuestion({
      input: process.stdin,
      output: process.stdout,
      quit: reason => shutdown.request('quit requested', quitRequest(reason)),
      logger,
    }),
    ...(framed
      ? {}
      : { plainInput: process.stdin }),
    ...(seedFrame
      ? {
          spinner: process.stderr,
          holdLogs: () => logger.holdOutput(),
        }
      : {}),
  })
  let server: InternalSidegresServer
  try {
    server = await createServer({
      ...toCreateServerOptions(options, logger),
      onShutdownRequest: () => shutdown.request('stop requested'),
      onFatal: () => shutdown.request('PGlite stopped', { silent: true, exitCode: 1 }),
      signal: shutdown.signal,
      onSeedProgress: seedUi.onSeedProgress,
      ...(seedUi.seedConfirm === undefined
        ? {}
        : { seedConfirm: seedUi.seedConfirm }),
      deferSeedHints: true,
      quietSeedRefusal: seedFrame,
    })
  }
  catch (error) {
    // Ctrl+C during the startup seed: createServer already cleaned up.
    if (shutdown.requested && error instanceof SidegresError && error.code === 'ABORTED') {
      process.exitCode = shutdown.startupAbortExitCode
      return
    }
    throw withUpgradeCommand(error, flags)
  }
  finally {
    seedUi.finish()
    splash?.stop()
  }
  shutdown.attach(server)
  if (shutdown.requested) {
    return
  }
  let initialBanner = true
  async function bannerInfo(): Promise<BannerInfo> {
    const initial = initialBanner
    initialBanner = false
    return {
      toolVersion: TOOL_VERSION,
      pgVersion: server.pgVersion,
      pgliteVersion: server.pgliteVersion,
      port: server.port,
      hosts: server.hosts,
      url: server.url,
      shadowUrl: server.shadowUrl,
      dataDir: server.dataDir,
      extensions: options.extensions,
      autoCreateExtension: options.autoCreateExtension,
      synchronousCommit: options.synchronousCommit,
      borrowAfterMs: options.prisma.borrowAfterMs,
      lockTimeoutMs: options.lockTimeoutMs,
      ...(options.seed === null
        ? {}
        : {
            seed: seedBannerValue(await seedBannerInfo(server, options.seedAuto ?? options.seed.auto, options.seed.label, initial)),
          }),
    }
  }
  const seedBlock = seedFrame
    ? startSeedResultBlock(server.seedStartup, { interactive })
    : null
  // The framed start screen continues the block's frame; the plain banner keeps a blank line above it.
  if (seedBlock !== null)
    process.stdout.write(`${BAR}\n${renderBlock(seedBlock, process.stdout.columns)}`)
  async function statusSection() {
    // Polled every second: never starts a seed staleness check (`t` and `sidegres status` do).
    const status = await server.passiveStatus().catch(() => null)
    return status === null
      ? []
      : renderStatusRows(status, {
          now: Date.now(),
          columns: process.stdout.columns ?? 80,
          color: !noColor,
          debug: logger.level === 'debug',
        })
  }
  async function startScreen(after: boolean): Promise<StartScreen> {
    const columns = process.stdout.columns
    const [info, status] = await Promise.all([
      bannerInfo(),
      statusSection(),
    ])
    return {
      text: `${renderStartScreen(info, {
        cwd: process.cwd(),
        color: !noColor,
        after,
        status,
        ...(columns === undefined
          ? {}
          : { columns }),
      }).join('\n')}\n`,
      status: frameRows(status, !noColor),
    }
  }
  const seedHint = seedHintPlacement({ framed, seedBlock: seedBlock !== null, seedStartup: server.seedStartup })
  if (seedHint?.beforeScreen === true)
    logger.info(seedHint.message)
  let shownScreen: StartScreen | undefined
  if (framed) {
    shownScreen = await startScreen(seedBlock !== null)
    process.stdout.write(shownScreen.text)
  }
  async function plainBanner() {
    const lines = renderStartOutput(await bannerInfo(), {
      cwd: process.cwd(),
      interactive,
      color: stdoutTty && !noColor,
      logLevel: options.logLevel,
      isTTY: stdoutTty,
    })
    return `${lines.join('\n')}\n`
  }
  if (!framed)
    process.stdout.write(await plainBanner())
  // The banner ends with the home footer: Esc right after it adds no second one.
  const footerAt = logger.written
  if (seedHint?.beforeScreen === false)
    logger.info(seedHint.message)
  const keysOff = keysOffNote({ ...keysWanted, term: env.TERM })
  if (keysOff !== undefined)
    logger.info(keysOff)
  if (interactive) {
    startInteractive({
      server,
      ...(options.seed === null
        ? {}
        : { seed: server.seed }),
      logger,
      shutdown,
      input: process.stdin,
      output: process.stdout,
      color: !noColor,
      footerAt,
      ...(framed
        ? {
            startScreen,
            screenAt: footerAt,
            statusRows: async () => frameRows(await statusSection(), !noColor),
            ...(shownScreen === undefined
              ? {}
              : { shownScreen }),
          }
        : { plainScreen: plainBanner }),
    })
  }
}
