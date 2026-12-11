import type { ConfigFlags, ConfigIssue, ResolveOptionsInput } from '../../../src/config/index.ts'
import { randomUUID } from 'node:crypto'
import { mkdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'pathe'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineConfig, resolveOptions } from '../../../src/config/index.ts'
import { SidegresError } from '../../../src/errors.ts'

const TMP_ROOT = fileURLToPath(new URL(`../../.tmp/config-${process.pid}`, import.meta.url))

const SOURCE_ENTRY = fileURLToPath(new URL('../../../src/index.ts', import.meta.url))

let cwd: string

beforeEach(async () => {
  cwd = join(TMP_ROOT, randomUUID())
  await mkdir(cwd, { recursive: true })
})

afterAll(async () => {
  await rm(TMP_ROOT, { recursive: true, force: true })
})

function run(input: Partial<ResolveOptionsInput> = {}) {
  return resolveOptions({ cwd, ...input })
}

async function writeConfig(content: string, name = 'sidegres.config.mjs') {
  const file = join(cwd, name)
  await writeFile(file, content)
  return file
}

async function issuesOf(promise: Promise<unknown>): Promise<ConfigIssue[]> {
  const error = await promise.then(() => null, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(SidegresError)
  if (!(error instanceof SidegresError)) {
    return []
  }
  expect(error.code).toBe('CONFIG_INVALID')
  const details = error.details
  if (typeof details !== 'object' || details === null || !('issues' in details) || !Array.isArray(details.issues)) {
    throw new Error('missing issues')
  }
  return details.issues
}

describe('defaults', () => {
  it('resolves every field without input', async () => {
    const options = await run()
    expect(options).toEqual({
      port: 5432,
      hosts: ['127.0.0.1', '::1'],
      mainDatabaseAliases: [],
      homeDir: join(cwd, '.sidegres'),
      dataDir: join(cwd, '.sidegres', 'data'),
      extensions: [],
      autoCreateExtension: false,
      synchronousCommit: true,
      walFlushIntervalMs: 1000,
      prisma: { shadowDatabase: 'prisma-shadow', borrowAfterMs: 0 },
      lockTimeoutMs: 0,
      maxConnections: 100,
      healthFile: null,
      logLevel: 'info',
      interactive: false,
      delta: { excludeTables: [] },
      configFile: null,
      configMtimeMs: null,
      configDir: cwd,
      seed: null,
      seedAuto: null,
    })
  })

  it('defaults memory to async commits and accepts an explicit override', async () => {
    expect((await run({
      flags: { memory: true },
    })).synchronousCommit).toBe(false)
    expect((await run({
      flags: { memory: true, syncCommit: true },
    })).synchronousCommit).toBe(true)
  })

  it('is deeply frozen', async () => {
    const options = await run()
    expect(Object.isFrozen(options)).toBe(true)
    expect(Object.isFrozen(options.hosts)).toBe(true)
    expect(Object.isFrozen(options.prisma)).toBe(true)
    expect(Object.isFrozen(options.delta.excludeTables)).toBe(true)
  })

  it('ignores retired environment settings', async () => {
    expect(await run({
      env: { PGLITE_PORT: '6000', WRITE_HEALTH_FILE: 'true' },
    })).toEqual(await run())
  })

  it('takes interactive from isTTY unless --no-interactive', async () => {
    expect((await run({ isTTY: true })).interactive).toBe(true)
    expect((await run({
      isTTY: true,
      flags: { interactive: false },
    })).interactive).toBe(false)
  })
})

describe('precedence', () => {
  it('resolves automatic extension creation from a flag, environment, or config', async () => {
    await writeConfig('export default { extensions: ["pg_trgm"], autoCreateExtension: true }')
    expect((await run()).autoCreateExtension).toBe(true)
    const env = { SIDEGRES_AUTO_CREATE_EXTENSION: 'false' }
    expect((await run({ env })).autoCreateExtension).toBe(false)
    expect((await run({
      flags: { autoCreateExtension: true },
      env,
    })).autoCreateExtension).toBe(true)
  })

  it('flag beats env beats file beats default', async () => {
    await writeConfig('export default { port: 3, logLevel: "warn", lockTimeoutMs: 7, maxConnections: 20, prisma: { borrowAfterMs: 9 } }')
    const options = await run({
      flags: { port: '1' },
      env: { SIDEGRES_PORT: '2', SIDEGRES_LOG_LEVEL: 'error' },
    })
    expect(options.port).toBe(1)
    expect(options.logLevel).toBe('error')
    expect(options.lockTimeoutMs).toBe(7)
    expect(options.maxConnections).toBe(20)
    expect(options.prisma.borrowAfterMs).toBe(9)
    expect(options.prisma.shadowDatabase).toBe('prisma-shadow')
  })

  it('treats empty environment values as unset', async () => {
    await writeConfig('export default { port: 3 }')
    const options = await run({
      env: { SIDEGRES_PORT: '', SIDEGRES_HOST: '', SIDEGRES_SYNC_COMMIT: '' },
    })
    expect(options.port).toBe(3)
    expect(options.hosts).toEqual(['127.0.0.1', '::1'])
  })

  it('maps every environment name', async () => {
    const options = await run({
      env: {
        SIDEGRES_PORT: '6000',
        SIDEGRES_HOST: '0.0.0.0',
        SIDEGRES_DATA_DIR: 'pg',
        SIDEGRES_SYNC_COMMIT: 'yes',
        SIDEGRES_TX_BORROW_MS: '0',
        SIDEGRES_LOG_LEVEL: 'warn',
        SIDEGRES_EXTENSIONS: 'pg_trgm, citext',
        SIDEGRES_SHADOW_DATABASE: 'shadow',
        SIDEGRES_HEALTH_FILE: 'health',
        SIDEGRES_DIR: 'home',
        SIDEGRES_LOCK_TIMEOUT: '5000',
        SIDEGRES_MAX_CONNECTIONS: '50',
      },
    })
    expect(options).toMatchObject({
      port: 6000,
      hosts: ['0.0.0.0'],
      homeDir: join(cwd, 'home'),
      dataDir: join(cwd, 'pg'),
      synchronousCommit: true,
      prisma: { shadowDatabase: 'shadow', borrowAfterMs: 0 },
      logLevel: 'warn',
      extensions: ['pg_trgm', 'citext'],
      healthFile: join(cwd, 'health'),
      lockTimeoutMs: 5000,
      maxConnections: 50,
    })
  })

  it('maps every flag', async () => {
    const flags: ConfigFlags = {
      port: '0',
      host: '127.0.0.1,::1,10.0.0.1',
      dir: 'home',
      dataDir: 'pg',
      logLevel: 'silent',
      lockTimeout: '250',
      maxConnections: '7',
      extension: 'pg_trgm',
      syncCommit: true,
      borrowMs: '50',
      shadowDatabase: 'custom',
      healthFile: 'h',
    }
    expect(await run({ flags })).toMatchObject({
      port: 0,
      hosts: ['127.0.0.1', '::1', '10.0.0.1'],
      homeDir: join(cwd, 'home'),
      dataDir: join(cwd, 'pg'),
      logLevel: 'silent',
      lockTimeoutMs: 250,
      maxConnections: 7,
      extensions: ['pg_trgm'],
      synchronousCommit: true,
      prisma: { shadowDatabase: 'custom', borrowAfterMs: 50 },
      healthFile: join(cwd, 'h'),
    })
  })

  it('--debug and SIDEGRES_DEBUG mean log level debug', async () => {
    expect((await run({
      flags: { debug: true, logLevel: 'warn' },
    })).logLevel).toBe('debug')
    expect((await run({
      env: { SIDEGRES_DEBUG: 'ON' },
    })).logLevel).toBe('debug')
    expect((await run({
      env: { SIDEGRES_DEBUG: 'true' },
      flags: { logLevel: 'warn' },
    })).logLevel).toBe('warn')
  })

  it('--no-shadow disables the shadow database over every other source', async () => {
    await writeConfig('export default { prisma: { shadowDatabase: "file-shadow" } }')
    const options = await run({
      flags: { shadow: false, shadowDatabase: 'x' },
      env: { SIDEGRES_SHADOW_DATABASE: 'y' },
    })
    expect(options.prisma.shadowDatabase).toBe(false)
  })

  it('accepts shadowDatabase false in the file', async () => {
    await writeConfig('export default { prisma: { shadowDatabase: false } }')
    expect((await run()).prisma.shadowDatabase).toBe(false)
  })

  it('rejects the main database as the shadow from every settings source', async () => {
    await writeConfig('export default { prisma: { shadowDatabase: "postgres" } }')
    const issues = await issuesOf(run({
      flags: { shadowDatabase: 'postgres' },
      env: { SIDEGRES_SHADOW_DATABASE: 'postgres' },
    }))
    expect(issues).toMatchObject([
      {
        source: 'flag',
        key: '--shadow-database',
        message: expect.stringContaining('main database'),
      },
      {
        source: 'env',
        key: 'SIDEGRES_SHADOW_DATABASE',
        message: expect.stringContaining('main database'),
      },
      {
        source: 'file',
        key: 'prisma.shadowDatabase',
        message: expect.stringContaining('main database'),
      },
    ])
  })

  it.each([
    '.',
    '..',
    'postgres\0ignored',
    '\uD800',
  ])('rejects shadow name %j that cannot roundtrip through a connection URL', async (shadowDatabase) => {
    const issues = await issuesOf(run({
      flags: { shadowDatabase },
    }))
    expect(issues).toEqual([
      expect.objectContaining({
        key: '--shadow-database',
        message: expect.stringContaining('connection URL'),
      }),
    ])
  })
})

describe('main database aliases', () => {
  it('passes exact, case-sensitive names through the file config', async () => {
    await writeConfig('export default { mainDatabaseAliases: ["app", "App", " app "] }')
    const { mainDatabaseAliases } = await run()
    expect(mainDatabaseAliases).toEqual(['app', 'App', ' app '])
    expect(Object.isFrozen(mainDatabaseAliases)).toBe(true)
  })

  it.each([
    ['app', 'app'],
    ['postgres'],
    ['prisma-shadow'],
    [''],
    [' '],
    ['.'],
    ['..'],
    ['a\0b'],
    ['\uD800'],
  ].map(aliases => ({ aliases })))('rejects invalid aliases $aliases', async ({ aliases }) => {
    const file = await writeConfig(`export default { mainDatabaseAliases: ${JSON.stringify(aliases)}, prisma: { shadowDatabase: false } }`)
    expect(await issuesOf(run())).toEqual([
      expect.objectContaining({
        source: 'file',
        key: expect.stringMatching(/^mainDatabaseAliases(?:\.\d+)?$/),
        file,
      }),
    ])
  })

  it('checks eligibility against the effective Prisma shadow name', async () => {
    const file = await writeConfig('export default { mainDatabaseAliases: ["app"], prisma: { shadowDatabase: "shadow" } }')
    expect((await run()).mainDatabaseAliases).toEqual(['app'])
    expect(await issuesOf(run({
      env: { SIDEGRES_SHADOW_DATABASE: 'app' },
    }))).toEqual([
      {
        source: 'file',
        key: 'mainDatabaseAliases',
        message: 'cannot include the configured Prisma shadow database',
        file,
      },
    ])
    expect((await run({
      env: { SIDEGRES_SHADOW_DATABASE: 'app' },
      flags: { shadow: false },
    })).mainDatabaseAliases).toEqual(['app'])
  })
})

describe('booleans from environment', () => {
  it.each(['true', 'YES', 'on', '1'])('accepts %s as true', async (value) => {
    expect((await run({
      env: { SIDEGRES_SYNC_COMMIT: value },
    })).synchronousCommit).toBe(true)
  })

  it.each(['false', 'No', 'OFF', '0'])('accepts %s as false', async (value) => {
    await writeConfig('export default { syncCommit: true }')
    expect((await run({
      env: { SIDEGRES_SYNC_COMMIT: value },
    })).synchronousCommit).toBe(false)
  })

  it.each(['y', 'enabled', '2', 'maybe'])('rejects %s', async (value) => {
    const issues = await issuesOf(run({
      env: { SIDEGRES_SYNC_COMMIT: value },
    }))
    expect(issues).toEqual([
      expect.objectContaining({ source: 'env', key: 'SIDEGRES_SYNC_COMMIT' }),
    ])
  })
})

describe('validation', () => {
  it.each([
    ['-1'],
    ['65536'],
    ['1.5'],
    ['abc'],
  ])('rejects port %s', async (port) => {
    const issues = await issuesOf(run({
      flags: { port },
    }))
    expect(issues).toEqual([
      expect.objectContaining({ source: 'flag', key: '--port' }),
    ])
  })

  it('accepts port boundaries', async () => {
    expect((await run({
      flags: { port: '65535' },
    })).port).toBe(65535)
    expect((await run({
      flags: { port: '0' },
    })).port).toBe(0)
  })

  it('rejects a negative or fractional borrow and lock timeout', async () => {
    const issues = await issuesOf(run({
      flags: { borrowMs: '-5' },
      env: { SIDEGRES_LOCK_TIMEOUT: '1.5' },
    }))
    expect(issues.map(issue => issue.key)).toEqual(['--borrow-ms', 'SIDEGRES_LOCK_TIMEOUT'])
  })

  it('rejects a max connection count below one or not an integer', async () => {
    const issues = await issuesOf(run({
      flags: { maxConnections: '0' },
      env: { SIDEGRES_MAX_CONNECTIONS: '2.5' },
    }))
    expect(issues.map(issue => issue.key)).toEqual(['--max-connections', 'SIDEGRES_MAX_CONNECTIONS'])
  })

  it('rejects an unknown log level', async () => {
    const issues = await issuesOf(run({
      env: { SIDEGRES_LOG_LEVEL: 'verbose' },
    }))
    expect(issues).toEqual([
      expect.objectContaining({ source: 'env', key: 'SIDEGRES_LOG_LEVEL' }),
    ])
  })

  it('rejects --memory together with --dir', async () => {
    const issues = await issuesOf(run({
      flags: { memory: true, dir: 'x' },
    }))
    expect(issues).toEqual([
      expect.objectContaining({ source: 'flag', key: '--memory' }),
    ])
  })

  it('rejects --memory together with --data-dir', async () => {
    const issues = await issuesOf(run({
      flags: { memory: true, dataDir: 'x' },
    }))
    expect(issues).toEqual([
      expect.objectContaining({ source: 'flag', key: '--memory' }),
    ])
  })

  it('lists every issue with its source', async () => {
    const file = await writeConfig('export default { port: 70000, prisma: { borrowAfterMs: -1 } }')
    const error = await run({
      flags: { port: 'x' },
      env: { SIDEGRES_TX_BORROW_MS: 'soon' },
    }).catch((caught: unknown) => caught)
    const issues = await issuesOf(Promise.reject(error))
    expect(issues).toEqual([
      expect.objectContaining({ source: 'flag', key: '--port' }),
      expect.objectContaining({ source: 'env', key: 'SIDEGRES_TX_BORROW_MS' }),
      expect.objectContaining({ source: 'file', key: 'port', file }),
      expect.objectContaining({ source: 'file', key: 'prisma.borrowAfterMs', file }),
    ])
    expect(error).toBeInstanceOf(SidegresError)
    expect(String(error instanceof Error && error.message)).toContain('--port')
  })
})

describe('host list', () => {
  it('splits on commas and trims', async () => {
    expect((await run({
      flags: { host: ' 0.0.0.0 , ::1 ,' },
    })).hosts).toEqual(['0.0.0.0', '::1'])
  })

  it('rejects an empty list', async () => {
    const issues = await issuesOf(run({
      flags: { host: ' , ' },
    }))
    expect(issues).toEqual([
      expect.objectContaining({ source: 'flag', key: '--host' }),
    ])
  })
})

describe('home directory', () => {
  it('derives <dataDir>.sidegres when dataDir is explicit', async () => {
    const options = await run({
      flags: { dataDir: 'prisma/pglite-data' },
    })
    expect(options.dataDir).toBe(join(cwd, 'prisma/pglite-data'))
    expect(options.homeDir).toBe(join(cwd, 'prisma/pglite-data.sidegres'))
  })

  it('uses an explicit dir over the dataDir rule', async () => {
    const options = await run({
      flags: { dataDir: 'pg' },
      env: { SIDEGRES_DIR: 'home' },
    })
    expect(options.homeDir).toBe(join(cwd, 'home'))
    expect(options.dataDir).toBe(join(cwd, 'pg'))
  })

  it('puts dataDir under an explicit dir', async () => {
    const options = await run({
      flags: { dir: 'home' },
    })
    expect(options.dataDir).toBe(join(cwd, 'home', 'data'))
  })

  it('gives memory mode a temp home directory', async () => {
    const tmpDir = join(cwd, 'tmp')
    const options = await run({
      flags: { memory: true, dataDir: 'memory://' },
      tmpDir,
      randomId: () => 'abc',
    })
    expect(options.dataDir).toBe('memory://')
    expect(options.homeDir).toBe(join(tmpDir, 'sidegres-abc'))
  })

  it('treats memory:// from the environment as memory mode', async () => {
    const options = await run({
      env: { SIDEGRES_DATA_DIR: 'memory://' },
      tmpDir: cwd,
      randomId: () => 'x',
    })
    expect(options.dataDir).toBe('memory://')
    expect(options.homeDir).toBe(join(cwd, 'sidegres-x'))
  })
})

describe('config file', () => {
  it.each(['sidegres.config.ts', 'sidegres.config.mjs', 'sidegres.config.js'])('finds %s in the working directory', async (name) => {
    await writeFile(join(cwd, 'package.json'), '{"type":"module"}')
    const file = await writeConfig('export default { port: 4000 }', name)
    const options = await run()
    expect(options.port).toBe(4000)
    expect(options.configFile).toBe(file)
  })

  it('prefers .ts over .mjs and .js', async () => {
    await writeConfig('export default { port: 1 }', 'sidegres.config.mjs')
    await writeConfig('export default { port: 2 }', 'sidegres.config.ts')
    expect((await run()).port).toBe(2)
  })

  it('loads --config and resolves its paths relative to the file', async () => {
    await mkdir(join(cwd, 'conf'))
    const file = join(cwd, 'conf', 'custom.mjs')
    await writeFile(file, 'export default { dataDir: "./pg", healthFile: "h", delta: { excludeTables: ["audit_log"] } }')
    const options = await run({
      flags: { config: 'conf/custom.mjs' },
    })
    expect(options.configFile).toBe(file)
    expect(options.dataDir).toBe(join(cwd, 'conf', 'pg'))
    expect(options.homeDir).toBe(join(cwd, 'conf', 'pg.sidegres'))
    expect(options.healthFile).toBe(join(cwd, 'conf', 'h'))
    expect(options.delta.excludeTables).toEqual(['audit_log'])
  })

  it('loads SIDEGRES_CONFIG, with --config winning', async () => {
    await writeConfig('export default { port: 1 }', 'a.mjs')
    await writeConfig('export default { port: 2 }', 'b.mjs')
    expect((await run({
      env: { SIDEGRES_CONFIG: 'a.mjs' },
    })).port).toBe(1)
    expect((await run({
      env: { SIDEGRES_CONFIG: 'a.mjs' },
      flags: { config: 'b.mjs' },
    })).port).toBe(2)
  })

  it.each(['sidegres.config.ts', 'sidegres.config.mjs'])('sees edits to %s within one process', async (name) => {
    const file = await writeConfig('export default { port: 1 }', name)
    expect((await run()).port).toBe(1)
    await writeFile(file, 'export default { port: 2 }')
    const later = new Date(Date.now() + 5000)
    await utimes(file, later, later)
    expect((await run()).port).toBe(2)
  })

  it('fails for a missing explicit file', async () => {
    const issues = await issuesOf(run({
      flags: { config: 'nope.ts' },
    }))
    expect(issues).toEqual([
      expect.objectContaining({ source: 'flag', key: '--config' }),
    ])
  })

  it('fails for unknown keys, also nested', async () => {
    await writeConfig('export default { port: 1, colour: "red", prisma: { shadow: false } }')
    const issues = await issuesOf(run())
    expect(issues.map(issue => [issue.source, issue.key, issue.message]).sort()).toEqual([
      ['file', 'colour', 'unknown key'],
      ['file', 'prisma.shadow', 'unknown key'],
    ])
  })

  it('fails without a default export', async () => {
    await writeConfig('export const port = 1')
    const issues = await issuesOf(run())
    expect(issues).toEqual([
      expect.objectContaining({ source: 'file', message: 'has no default export' }),
    ])
  })

  it('fails when the file throws', async () => {
    await writeConfig('throw new Error("boom")')
    const issues = await issuesOf(run())
    expect(issues[0]?.message).toContain('boom')
  })

  it('carries a seed definition by reference and sets configDir to the config file directory', async () => {
    await mkdir(join(cwd, 'conf'))
    const file = join(cwd, 'conf', 'custom.mjs')
    await writeFile(file, [
      `import { localDir } from ${JSON.stringify(SOURCE_ENTRY)}`,
      `export const seed = localDir('./testdata', { params: { 'demo.target_date': null } })`,
      `export default { seed }`,
    ].join('\n'))
    const options = await run({
      flags: { config: 'conf/custom.mjs' },
    })
    expect(options.configDir).toBe(join(cwd, 'conf'))
    expect(options.seed).toMatchObject({ label: 'local:./testdata', sourceId: 'dir:testdata' })
    expect(Object.isFrozen(options)).toBe(true)
    const loaded: unknown = await import(`${pathToFileURL(file).href}?t=${String((await stat(file)).mtimeMs)}`)
    expect(z.looseObject({
      seed: z.unknown(),
    }).parse(loaded).seed).toBe(options.seed)
  })

  it('accepts a seed definition made by another package copy (structural brand)', async () => {
    await writeConfig([
      `const seed = Object.freeze({ kind: 'sidegres.seed', contract: 1, label: 'acme/app-testdata', sourceId: 'custom:acme/app-testdata', auto: 'if-empty', verifyOnSeed: true, refreshOn: [], resolve: async () => ({ dir: '.', version: 'v1' }), apply: async () => {} })`,
      `export default { seed }`,
    ].join('\n'))
    expect((await run()).seed).toMatchObject({
      kind: 'sidegres.seed',
      contract: 1,
      label: 'acme/app-testdata',
      auto: 'if-empty',
    })
  })

  it.each([
    ['without auto', ''],
    ['with an unknown auto', `auto: 'always',`],
    ['with a negative afterTimeoutMs', `auto: false, afterTimeoutMs: -1,`],
    ['with refreshOn as a string', `auto: false, refreshOn: 'demo.day',`],
    ['with a params value that is no schema', `auto: false, params: {},`],
    ['with an empty after command', `auto: false, after: '',`],
  ])('rejects a branded seed definition %s', async (_name, fields) => {
    await writeConfig([
      `const seed = { kind: 'sidegres.seed', contract: 1, label: 'acme/app-testdata', sourceId: 'custom:acme/app-testdata', ${fields} resolve: async () => ({ dir: '.', version: 'v1' }), apply: async () => {} }`,
      `export default { seed }`,
    ].join('\n'))
    expect(await issuesOf(run())).toEqual([
      expect.objectContaining({ key: 'seed', message: 'expected a seed definition (defineSeed, localDir, githubRelease)' }),
    ])
  })

  it('rejects a seed value that is no seed definition', async () => {
    await writeConfig('export default { seed: { label: "fake" } }')
    const issues = await issuesOf(run())
    expect(issues).toEqual([
      expect.objectContaining({ source: 'file', key: 'seed', message: 'expected a seed definition (defineSeed, localDir, githubRelease)' }),
    ])
  })

  it('rejects a branded seed definition without its hooks', async () => {
    await writeConfig(`export default { seed: { kind: 'sidegres.seed', contract: 1, label: 'acme/app-testdata', sourceId: 'custom:acme/app-testdata' } }`)
    const issues = await issuesOf(run())
    expect(issues).toEqual([
      expect.objectContaining({ source: 'file', key: 'seed', message: 'expected a seed definition (defineSeed, localDir, githubRelease)' }),
    ])
  })

  it('resolves --seed / --no-seed / SIDEGRES_SEED_AUTO; flags win over the environment', async () => {
    expect((await run()).seedAuto).toBeNull()
    expect((await run({
      flags: { seed: false },
    })).seedAuto).toBe(false)
    expect((await run({
      flags: { seed: true },
    })).seedAuto).toBe('refresh')
    expect((await run({
      env: { SIDEGRES_SEED_AUTO: 'false' },
    })).seedAuto).toBe(false)
    expect((await run({
      env: { SIDEGRES_SEED_AUTO: 'if-empty' },
    })).seedAuto).toBe('if-empty')
    expect((await run({
      env: { SIDEGRES_SEED_AUTO: 'refresh' },
    })).seedAuto).toBe('refresh')
    expect((await run({
      flags: { seed: false },
      env: { SIDEGRES_SEED_AUTO: 'refresh' },
    })).seedAuto).toBe(false)
    expect((await run({
      env: { SIDEGRES_SEED_AUTO: '' },
    })).seedAuto).toBeNull()
  })

  it('--seed keeps the configured action unless it is off', async () => {
    const seed = (auto: string) => [
      `import { localDir } from ${JSON.stringify(SOURCE_ENTRY)}`,
      `export default { seed: localDir('./testdata', { auto: ${auto} }) }`,
    ].join('\n')
    await writeConfig(seed(`'if-empty'`))
    expect((await run({
      flags: { seed: true },
    })).seedAuto).toBe('if-empty')
    expect((await run({
      flags: { seed: true },
      env: { SIDEGRES_SEED_AUTO: 'refresh' },
    })).seedAuto).toBe('refresh')
    expect((await run({
      flags: { seed: true },
      env: { SIDEGRES_SEED_AUTO: 'false' },
    })).seedAuto).toBe('if-empty')
    const file = await writeConfig(seed('false'))
    // A distinct mtime, so the import cache does not serve the first file.
    await utimes(file, new Date(), new Date(Date.now() + 10_000))
    expect((await run({
      flags: { seed: true },
    })).seedAuto).toBe('refresh')
    expect((await run()).seedAuto).toBeNull()
  })

  it('--seed without a seed: the environment action if on, else refresh', async () => {
    expect((await run({
      flags: { seed: true },
      env: { SIDEGRES_SEED_AUTO: 'if-empty' },
    })).seedAuto).toBe('if-empty')
    expect((await run({
      flags: { seed: true },
      env: { SIDEGRES_SEED_AUTO: 'false' },
    })).seedAuto).toBe('refresh')
  })

  it('rejects an invalid SIDEGRES_SEED_AUTO', async () => {
    const issues = await issuesOf(run({
      env: { SIDEGRES_SEED_AUTO: 'always' },
    }))
    expect(issues).toEqual([
      { source: 'env', key: 'SIDEGRES_SEED_AUTO', message: 'expected false, if-empty or refresh' },
    ])
  })

  it('records the config file mtime at load', async () => {
    const file = await writeConfig('export default {}')
    const loaded = new Date(Date.now() - 60_000)
    await utimes(file, loaded, loaded)
    expect((await run()).configMtimeMs).toBe((await stat(file)).mtimeMs)
  })

  it('defineConfig returns its input', () => {
    const config = {
      port: 1,
      prisma: { shadowDatabase: false },
    } as const
    expect(defineConfig(config)).toBe(config)
  })
})
