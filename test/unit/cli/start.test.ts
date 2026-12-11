import { parseArgs } from 'citty'
import { describe, expect, it } from 'vitest'
import { validateCommandArgs, wantsVersion, withDefaultCommand } from '../../../src/cli/argv.ts'
import { startArgs, subCommands } from '../../../src/cli/commands.ts'
import { FRAMED_MIN_ROWS, seedHintPlacement, startLayout, toConfigFlags, toCreateServerOptions, withUpgradeCommand } from '../../../src/cli/commands/start.ts'
import { resolveOfflineTarget, resolveTarget } from '../../../src/cli/target.ts'
import { resolveOptions } from '../../../src/config/index.ts'
import { SidegresError } from '../../../src/errors.ts'
import { silentLogger } from '../../../src/logger.ts'
import { localDir } from '../../../src/seed/index.ts'

function flags(argv: string[]) {
  return toConfigFlags(parseArgs(argv, startArgs))
}

describe('start flags', () => {
  it('leaves unset flags undefined', () => {
    expect(Object.values(flags([])).every(value => value === undefined)).toBe(true)
  })

  it('maps every flag', () => {
    expect(flags([
      '-p',
      '0',
      '--host',
      '0.0.0.0,::',
      '--dir',
      'h',
      '--data-dir',
      'd',
      '--config',
      'c.ts',
      '--log-level',
      'warn',
      '--debug',
      '--memory',
      '--lock-timeout',
      '50',
      '-x',
      'pg_trgm',
      '--auto-create-extension',
      '--sync-commit',
      '--borrow-ms',
      '0',
      '--shadow-database',
      's',
      '--health-file',
      'hf',
      '--max-connections',
      '20',
    ])).toEqual({
      port: '0',
      host: '0.0.0.0,::',
      dir: 'h',
      dataDir: 'd',
      config: 'c.ts',
      logLevel: 'warn',
      debug: true,
      memory: true,
      lockTimeout: '50',
      maxConnections: '20',
      extension: 'pg_trgm',
      autoCreateExtension: true,
      syncCommit: true,
      borrowMs: '0',
      shadowDatabase: 's',
      shadow: undefined,
      healthFile: 'hf',
      interactive: undefined,
    })
  })

  it('maps negative booleans to false', () => {
    expect(flags(['--no-shadow', '--no-interactive', '--no-auto-create-extension']))
      .toMatchObject({ shadow: false, interactive: false, autoCreateExtension: false })
  })

  it('keeps the last value of a repeated flag', () => {
    expect(flags(['--port', '1', '--port', '2']).port).toBe('2')
  })

  it('keeps explicit extensions in the upgrade command', () => {
    const error = new SidegresError('PG_MAJOR_MISMATCH', 'Run `sidegres upgrade` to convert the database.')
    const expected = 'sidegres upgrade --data-dir \'my data\' --extension \'pg_trgm, citext\''
    expect(withUpgradeCommand(error, flags([
      '--data-dir',
      'my data',
      '-x',
      'pg_trgm, citext',
    ]))).toMatchObject({
      message: `Run \`${expected}\` to convert the database.`,
      details: { upgradeCommand: expected },
    })
  })

  it('passes the suggested upgrade extension flag to the offline database', async () => {
    const args = [
      '--data-dir',
      'my data',
      '--extension',
      'pg_trgm, citext',
    ]
    const given = subCommands.upgrade.args
    const definitions = (typeof given === 'function'
      ? await given()
      : given) ?? {}
    validateCommandArgs(args, definitions)
    const target = await resolveOfflineTarget(parseArgs(args, definitions), { SIDEGRES_EXTENSIONS: 'hstore', SIDEGRES_PORT: 'invalid' }, '/work')
    expect(target).not.toHaveProperty('port')
    expect(target.offline).toMatchObject({
      dataDir: '/work/my data',
      extensions: ['pg_trgm', 'citext'],
      seed: null,
      configDir: '/work',
    })
  })

  it('resolves an explicitly addressed port over an invalid environment port', async () => {
    expect(await resolveTarget({ port: '4321' }, { SIDEGRES_PORT: 'invalid' }, '/work')).toMatchObject({ port: 4321 })
  })

  it('ignores the retired port environment setting when resolving a running server', async () => {
    expect(await resolveTarget({}, { PGLITE_PORT: '4321' }, '/work')).not.toHaveProperty('port')
  })
})

describe('resolved options to createServer', () => {
  it('maps every field', async () => {
    const options = await resolveOptions({
      cwd: '/work',
      flags: {
        port: '1',
        host: '::1',
        dataDir: 'pg',
        syncCommit: true,
        borrowMs: '5',
        lockTimeout: '7',
        maxConnections: '3',
        extension: 'pg_trgm,citext',
        autoCreateExtension: true,
        shadow: false,
        healthFile: 'h',
      },
    })
    expect(toCreateServerOptions(options, silentLogger)).toEqual({
      port: 1,
      hosts: ['::1'],
      mainDatabaseAliases: [],
      dir: '/work/pg.sidegres',
      dataDir: '/work/pg',
      extensions: ['pg_trgm', 'citext'],
      autoCreateExtension: true,
      syncCommit: true,
      prisma: { shadowDatabase: false, borrowAfterMs: 5 },
      lockTimeoutMs: 7,
      maxConnections: 3,
      delta: { excludeTables: [] },
      healthFile: '/work/h',
      configDir: '/work',
      logger: silentLogger,
    })
  })

  it('passes the seed definition by reference', async () => {
    const seed = localDir('./testdata')
    const options = {
      ...await resolveOptions({ cwd: '/work' }),
      seed,
    }
    expect(toCreateServerOptions(options, silentLogger).seed).toBe(seed)
  })
})

describe('default command', () => {
  const commands = new Set(['start', 'status'])

  it.each([
    [
      [],
      ['start'],
    ],
    [
      ['--port', '5433'],
      ['start', '--port', '5433'],
    ],
    [
      ['start', '--port', '5433'],
      ['start', '--port', '5433'],
    ],
    [
      ['status'],
      ['status'],
    ],
    [
      ['--help'],
      ['--help'],
    ],
    [
      ['--version'],
      ['--version'],
    ],
    [
      ['--memory', '--help'],
      ['start', '--memory', '--help'],
    ],
  ])('%j -> %j', (input, output) => {
    expect(withDefaultCommand(input, commands)).toEqual(output)
  })

  it('answers --version for every command', () => {
    expect(wantsVersion(['start', '--version'])).toBe(true)
    expect(wantsVersion(['start', '-p', '1'])).toBe(false)
  })

  it('treats version flags after -- as positional values', () => {
    expect(wantsVersion(['snapshot', 'save', '--', '--version'])).toBe(false)
    expect(wantsVersion(['export', '--', '-v'])).toBe(false)
  })
})

describe('start layout', () => {
  it('frames the start screen and the startup seed only on an interactive, non-silent terminal', () => {
    expect(startLayout({ interactive: true, logLevel: 'info', stderrTty: true })).toEqual({ framed: true, seedFrame: true })
    // --no-interactive on a TTY, or piped: plain banner, seed lines logged as before.
    expect(startLayout({ interactive: false, logLevel: 'info', stderrTty: true })).toEqual({ framed: false, seedFrame: false })
    expect(startLayout({ interactive: true, logLevel: 'silent', stderrTty: true })).toEqual({ framed: false, seedFrame: false })
    expect(startLayout({ interactive: true, logLevel: 'info', stderrTty: false })).toEqual({ framed: true, seedFrame: false })
  })

  it('keeps the plain banner on a terminal too short for a guided prompt', () => {
    expect(startLayout({
      interactive: true,
      logLevel: 'info',
      stderrTty: true,
      rows: FRAMED_MIN_ROWS - 1,
    })).toEqual({ framed: false, seedFrame: false })
    expect(startLayout({
      interactive: true,
      logLevel: 'info',
      stderrTty: true,
      rows: FRAMED_MIN_ROWS,
    })).toEqual({ framed: true, seedFrame: true })
  })
})

describe('startup seed hint', () => {
  const hint = { action: 'hint', message: 'seed source changed; run sidegres seed to switch', summary: 'seed source changed' } as const

  it('goes above the framed start screen, so the screen stays the last output and goes live', () => {
    expect(seedHintPlacement({ framed: true, seedBlock: false, seedStartup: hint })).toEqual({ message: hint.message, beforeScreen: true })
  })

  it('stays below the plain banner, as before', () => {
    expect(seedHintPlacement({ framed: false, seedBlock: false, seedStartup: hint })).toEqual({ message: hint.message, beforeScreen: false })
  })

  it('is not logged when a seed block shows it, or without a hint', () => {
    expect(seedHintPlacement({ framed: true, seedBlock: true, seedStartup: hint })).toBeNull()
    expect(seedHintPlacement({ framed: true, seedBlock: false, seedStartup: null })).toBeNull()
  })
})
