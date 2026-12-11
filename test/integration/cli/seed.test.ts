import type { TransferIo } from '../../../src/cli/transfer.ts'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { seedResetRun, seedRunRun, seedStatusRun, seedUndoRun } from '../../../src/cli/commands/seed.ts'
import { runCommand } from '../../../src/cli/exitCodes.ts'
import { seedFilesDir } from '../../../src/home/index.ts'
import { localDir } from '../../../src/index.ts'
import { SeedCache } from '../../../src/seed/cache.ts'
import { seedStatusSchema } from '../../../src/seed/schemas.ts'
import { killCliServers, queryCli, runCli, startCli } from '../../helpers/cli.ts'
import { startTestServer } from '../../helpers/server.ts'
import { tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('cli-seed')
afterEach(killCliServers)
afterAll(dirs.cleanup)

const FIXTURE = fileURLToPath(new URL('../../fixtures/seed/basic', import.meta.url))
const SOURCE_ENTRY = fileURLToPath(new URL('../../../src/index.ts', import.meta.url))
const HEAVY_TIMEOUT_MS = 120_000
const PARAMS = `{ params: { 'demo.target_date': '2026-06-03' } }`

/** A project with the fixture seed; `entry` is what the config imports `localDir` from. */
async function project(entry = '@sidebase/sidegres', options = PARAMS) {
  const cwd = await dirs.create('project')
  await cp(FIXTURE, join(cwd, 'testdata'), { recursive: true })
  await writeFile(join(cwd, 'sidegres.config.mjs'), [
    `import { defineConfig, localDir } from ${JSON.stringify(entry)}`,
    `export default defineConfig({ seed: localDir('./testdata', ${options}) })`,
  ].join('\n'))
  return cwd
}

function fakeIo(cwd: string, answers: string[] = [], onInterrupt: TransferIo['onInterrupt'] = () => () => {}) {
  const out: string[] = []
  const err: string[] = []
  const questions: string[] = []
  const io = {
    stdout: {
      write: (chunk: string) => out.push(chunk),
    },
    stderr: {
      write: (chunk: string) => err.push(chunk),
    },
    interactive: true,
    ask: vi.fn(async (question: string) => {
      questions.push(question)
      return answers.shift() ?? 'n'
    }),
    cwd,
    setExitCode: vi.fn(),
    onInterrupt,
    exit: vi.fn(),
  } satisfies TransferIo
  return {
    io,
    questions,
    get stdout() {
      return out.join('')
    },
    get stderr() {
      return err.join('')
    },
  }
}

describe('cli: sidegres seed (built CLI)', () => {
  it('seeds offline, prints the result and status, refuses without --yes when data exists', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const cwd = await project()
    const seeded = await runCli(['seed', '--set', 'demo.target_date=2026-06-10'], { cwd })
    expect(seeded.code).toBe(0)
    expect(seeded.stdout).toContain('seeded local:./testdata v2026.01.05-test in')
    expect(seeded.stdout).toMatch(/tables {6}2\n {2}rows {8}4/)
    expect(seeded.stdout).toContain('  params      demo.target_date=2026-06-10\n')
    expect(seeded.stdout).toContain('  snapshot    @seed\n')
    expect(seeded.stdout).not.toContain('undo')
    expect(seeded.stderr).toContain('applying SQL statements')

    const status = await runCli(['seed', 'status', '--json'], { cwd })
    expect(status.code).toBe(0)
    expect(JSON.parse(status.stdout)).toMatchObject({
      configured: true,
      seeded: {
        params: { 'demo.target_date': '2026-06-10' },
        overrides: { 'demo.target_date': '2026-06-10' },
      },
      running: 'idle',
    })
    const block = await runCli(['seed', 'status'], { cwd })
    expect(block.stdout).toContain('seed  local:./testdata\n  version     v2026.01.05-test')
    expect(block.stdout).toContain('demo.target_date = 2026-06-10')

    const refused = await runCli(['seed', 'run'], { cwd })
    expect(refused.code).toBe(2)
    expect(refused.stderr).toContain('seed needs confirmation; pass --yes')
    const again = await runCli(['seed', '--yes', '--json'], { cwd })
    expect(again.code).toBe(0)
    expect(JSON.parse(again.stdout)).toMatchObject({ operation: 'seed', preSeedSnapshot: true })

    const reset = await runCli(['seed', 'reset'], { cwd })
    expect(reset.code).toBe(2)
    expect(reset.stderr).toContain('seed reset needs confirmation; pass --yes')
    expect((await runCli(['seed', 'reset', '-y'], { cwd })).stdout).toContain('reset to the seeded state')
    expect((await runCli(['seed', 'verify'], { cwd })).stdout).toContain('2 checks ok')
    expect((await runCli([
      'seed',
      'refresh',
      '--set',
      'demo.target_date=2026-06-17',
    ], { cwd })).stdout).toContain('refreshed local:./testdata')
    expect((await runCli(['seed', 'undo', '--yes'], { cwd })).stdout).toContain('restored the data from before the seed')
  })

  it('prints the not-seeded status without a home and the after command in the result', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const cwd = await project('@sidebase/sidegres', `{ params: { 'demo.target_date': '2026-06-03' }, after: ['node', '-e', 'process.exit(0)', 'secret-token'] }`)
    const status = await runCli(['seed', 'status'], { cwd })
    expect(status.code).toBe(0)
    expect(status.stdout).toContain('seed  local:./testdata\n  not seeded')
    const json = await runCli(['seed', 'status', '--json'], { cwd })
    expect(json.code).toBe(0)
    expect(JSON.parse(json.stdout)).toMatchObject({
      configured: true,
      label: 'local:./testdata',
      sourceId: 'dir:testdata',
      seeded: null,
      running: 'idle',
    })
    const noConfig = await runCli(['seed', 'status'], { cwd: await dirs.create('no-config') })
    expect(noConfig.code).toBe(2)
    expect(noConfig.stderr).toContain('SEED_NOT_CONFIGURED')

    const tagged = await runCli(['seed', '--tag', 'v2027.01.01'], { cwd })
    expect(tagged.code).toBe(2)
    expect(tagged.stderr).toContain('error USAGE: this seed has no versions; --tag needs a release source')

    const seeded = await runCli(['seed'], { cwd })
    expect(seeded.code).toBe(0)
    expect(seeded.stdout).toMatch(/ {2}after {7}node \(\d+\.\ds\)\n/)
    expect(seeded.stdout).not.toContain('secret-token')
  })

  it('release seed from the cache: --tag, newer version and cache figures in status, prune', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const cacheDir = join(await dirs.create('seed-cache'), 'cache')
    const env = { SIDEGRES_SEED_CACHE_DIR: cacheDir }
    const cache = new SeedCache({ root: cacheDir, env: {} })
    await cache.publish('gh:acme/app-testdata', 'v1', dir => cp(FIXTURE, dir, { recursive: true }))
    await cache.publish('gh:acme/other-testdata', 'v1', dir => writeFile(join(dir, 'manifest.json'), '{}'))
    await cache.writeLatest('gh:acme/app-testdata', 'v2')
    const cwd = await dirs.create('release-project')
    await writeFile(join(cwd, 'sidegres.config.mjs'), [
      `import { defineConfig, githubRelease } from '@sidebase/sidegres'`,
      `export default defineConfig({ seed: githubRelease('acme/app-testdata', { version: 'v1', ${PARAMS.slice(2, -2)} }) })`,
    ].join('\n'))

    const before = await runCli(['seed', 'status', '--json'], { cwd, env })
    expect(before.code).toBe(0)
    const usage = seedStatusSchema.parse(JSON.parse(before.stdout))
    expect(usage).toMatchObject({
      seeded: null,
      newerVersion: null,
      cache: { limitBytes: 2 * 1024 ** 3, sources: 2 },
    })
    expect(usage.cache.bytes).toBeGreaterThan(0)

    const seeded = await runCli(['seed', '--tag', 'v1'], { cwd, env })
    expect(seeded.code, seeded.stderr).toBe(0)
    expect(seeded.stdout).toContain('seeded acme/app-testdata v1 in')

    const status = await runCli(['seed', 'status', '--json'], { cwd, env })
    expect(JSON.parse(status.stdout)).toMatchObject({
      seeded: { version: 'v1', sourceId: 'gh:acme/app-testdata' },
      newerVersion: 'v2',
      project: {
        snapshots: [
          { name: '@seed' },
        ],
      },
      cache: { sources: 2 },
    })
    const block = await runCli(['seed', 'status'], { cwd, env })
    expect(block.stdout).toContain('  version     v1 (newer: v2)\n')
    expect(block.stdout).toMatch(/\n {2}project {5}@seed \S+ \S+ · files \S+ \S+\n/)
    expect(block.stdout).toMatch(/\n {2}cache {7}\S+ \S+ of 2\.0 GB \(2 sources\)\n/)

    for (const command of [
      'status',
      'refresh',
      'reset',
      'verify',
      'prune',
    ]) {
      const rejected = await runCli(['seed', command, '--tag', 'v1'], { cwd, env })
      expect(rejected.code, command).toBe(2)
      expect(rejected.stderr).toContain('Unknown option --tag')
    }

    const noConfig = await dirs.create('prune-no-config')
    const kept = await runCli(['seed', 'prune', '--json'], { cwd: noConfig, env })
    expect(kept.code).toBe(0)
    expect(JSON.parse(kept.stdout)).toEqual({ removedBytes: 0, removedEntries: 0 })
    const pruned = await runCli(['seed', 'prune', '--all'], { cwd: noConfig, env })
    expect(pruned.code).toBe(0)
    expect(pruned.stdout).toMatch(/^pruned 2 entries \(\S+ \S+\)\n$/)
    const after = seedStatusSchema.parse(JSON.parse((await runCli(['seed', 'status', '--json'], { cwd, env })).stdout))
    expect(after.cache).toEqual({ bytes: 0, limitBytes: 2 * 1024 ** 3, sources: 0 })
    expect(after.newerVersion).toBeNull()
  })

  it('rejects usage errors with exit 2', async () => {
    const cwd = await project()
    for (const [args, message] of [
      [
        ['seed', '--set', '--dir', 'x'],
        'Option --set requires a value',
      ],
      [
        ['seed', 'refresh', '--set', '-y'],
        'Option --set requires a value',
      ],
      [
        ['seed', 'unknown'],
        'error USAGE',
      ],
      [
        ['seed', 'status', '--nope'],
        'Unknown option --nope',
      ],
      [
        ['seed', '--set', 'novalue'],
        'error SEED_PARAM_INVALID: --set expects key=value',
      ],
    ] satisfies Array<[string[], string]>) {
      const result = await runCli(args, { cwd })
      expect(result.code, args.join(' ')).toBe(2)
      expect(result.stderr).toContain(message)
    }
  })

  it('maps seed errors to their exit codes', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const empty = await dirs.create('no-seed')
    const notConfigured = await runCli(['seed'], { cwd: empty })
    expect(notConfigured.code).toBe(2)
    expect(notConfigured.stderr).toContain('SEED_NOT_CONFIGURED')

    const cwd = await project()
    const homeDir = join(cwd, '.sidegres')
    const { port } = await startCli(['--dir', homeDir, '--no-seed'], { cwd })
    const notSeeded = await runCli(['seed', 'verify'], { cwd })
    expect(notSeeded.code).toBe(8)
    expect(notSeeded.stderr).toContain('SEED_NOT_SEEDED')
    const unknown = await runCli(['seed', '--set', 'demo.nope=1'], { cwd })
    expect(unknown.code).toBe(2)
    expect(unknown.stderr).toContain('SEED_PARAM_INVALID')

    expect((await runCli(['seed'], { cwd })).code).toBe(0)
    expect((await queryCli(port, `SELECT value FROM demo.meta WHERE key = 'anchor_date'`)).rows).toEqual([
      { value: '2026-06-01' },
    ])
    await writeFile(join(seedFilesDir(homeDir), 'verify.sql'), `SELECT 'items' AS id, 'items exist' AS title, false AS ok`)
    const failing = await runCli(['seed', 'verify'], { cwd })
    expect(failing.code).toBe(20)
    expect(failing.stdout).toContain('verify failed: 1 of 1 checks\n  items  items exist')
    expect(failing.stderr).toContain('SEED_VERIFY_FAILED')

    await writeFile(join(cwd, 'testdata', 'data.sql'), 'INSERT INTO missing_table VALUES (1);')
    const tampered = await runCli(['seed', '--yes'], { cwd })
    expect(tampered.code).toBe(19)
    expect(tampered.stderr).toContain('SEED_CHECKSUM_MISMATCH')
    const manifestFile = join(cwd, 'testdata', 'manifest.json')
    const manifest = z.looseObject({}).parse(JSON.parse(await readFile(manifestFile, 'utf8')))
    delete manifest.assets
    await writeFile(manifestFile, JSON.stringify(manifest))
    const broken = await runCli(['seed', '--yes'], { cwd })
    expect(broken.code).toBe(20)
    expect(broken.stderr).toContain('SEED_FAILED')
    expect((await queryCli(port, 'SELECT count(*)::int AS count FROM demo.item')).rows).toEqual([
      { count: 3 },
    ])
  })
})

describe('cli: sidegres seed prompts (in-process)', () => {
  it('asks before replacing data: N cancels, y seeds; reset and undo ask too', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const cwd = await project(SOURCE_ENTRY)
    await runCommand(() => seedRunRun({}, [], fakeIo(cwd).io))

    const declined = fakeIo(cwd, ['n'])
    await runCommand(() => seedRunRun({}, [], declined.io), declined.io)
    expect(declined.questions[0]).toMatch(/has 2 tables and 4 rows\. Replace it with local:\.\/testdata v2026\.01\.05-test\? .*@pre-seed/)
    expect(declined.stdout).toBe('cancelled\n')
    expect(declined.io.setExitCode).toHaveBeenCalledWith(1)

    const accepted = fakeIo(cwd, ['y'])
    await runCommand(() => seedRunRun({ json: true }, [], accepted.io), accepted.io)
    expect(z.object({
      preSeedSnapshot: z.boolean(),
    }).parse(JSON.parse(accepted.stdout)).preSeedSnapshot).toBe(true)

    const reset = fakeIo(cwd, ['n'])
    await runCommand(() => seedResetRun({}, reset.io), reset.io)
    expect(reset.questions[0]).toMatch(/to the seeded state from \d{4}-\d\d-\d\d \d\d:\d\d\? Changes since then are lost/)
    expect(reset.stdout).toBe('cancelled\n')

    const undo = fakeIo(cwd, ['y'])
    await runCommand(() => seedUndoRun({}, undo.io), undo.io)
    expect(undo.questions[0]).toMatch(/replace .* with @pre-seed \(\d{4}-\d\d-\d\d \d\d:\d\d\)\?/)
    expect(undo.stdout).toContain('restored the data from before the seed')

    const status = fakeIo(cwd)
    await runCommand(() => seedStatusRun({}, status.io), status.io)
    expect(status.stdout).toContain('  not seeded')
  })

  it('resends the approved version: a source that changed meanwhile is refused (localDir confirm path otherwise works)', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const cwd = await project(SOURCE_ENTRY)
    await runCommand(() => seedRunRun({}, [], fakeIo(cwd).io))
    const manifestFile = join(cwd, 'testdata', 'manifest.json')
    const changed = fakeIo(cwd, ['y'])
    changed.io.ask.mockImplementationOnce(async () => {
      const manifest = z.looseObject({
        version: z.string(),
      }).parse(JSON.parse(await readFile(manifestFile, 'utf8')))
      await writeFile(manifestFile, JSON.stringify({ ...manifest, version: 'v2026.02.02-test' }))
      return 'y'
    })
    await runCommand(() => seedRunRun({}, [], changed.io), changed.io)
    expect(changed.stderr).toContain('error SEED_VERSION_MISMATCH: the seed changed while waiting for confirmation (v2026.01.05-test → v2026.02.02-test); run sidegres seed again')
    expect(changed.io.exit).toHaveBeenCalledWith(19)
  })

  it('offline seed runs after with the configured pg_trgm policy', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const cwd = await dirs.create('project')
    await cp(FIXTURE, join(cwd, 'testdata'), { recursive: true })
    await writeFile(join(cwd, 'sidegres.config.mjs'), [
      `import pg from ${JSON.stringify(import.meta.resolve('pg'))}`,
      `import { writeFile } from 'node:fs/promises'`,
      `import { defineConfig, localDir } from ${JSON.stringify(SOURCE_ENTRY)}`,
      `export default defineConfig({ extensions: ['pg_trgm'], autoCreateExtension: true, seed: localDir('./testdata', { ...${PARAMS}, after: async (ctx) => {`,
      `  const client = new pg.Client({ connectionString: ctx.url })`,
      `  await client.connect()`,
      `  const { rows } = await client.query("SELECT count(*)::int AS count FROM pg_extension WHERE extname = 'pg_trgm'")`,
      `  await client.end()`,
      `  await writeFile(${JSON.stringify(join(cwd, 'trgm.txt'))}, String(rows[0].count))`,
      `} }) })`,
    ].join('\n'))
    const seeded = fakeIo(cwd)
    await runCommand(() => seedRunRun({}, [], seeded.io), seeded.io)
    expect(seeded.stderr).not.toContain('error')
    expect(await readFile(join(cwd, 'trgm.txt'), 'utf8')).toBe('1')
  })

  it('offline Ctrl+C aborts the seed', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const cwd = await project(SOURCE_ENTRY)
    const interrupted = fakeIo(cwd, [], (abort) => {
      abort()
      return () => {}
    })
    await runCommand(() => seedRunRun({}, [], interrupted.io), interrupted.io)
    expect(interrupted.stderr).toContain('error ABORTED')
  })

  it('online Ctrl+C exits 130 and the server finishes the seed', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const cwd = await project(SOURCE_ENTRY)
    const homeDir = join(cwd, 'home')
    await mkdir(homeDir)
    const server = await startTestServer({
      dir: homeDir,
      dataDir: join(homeDir, 'data'),
      seed: localDir('./testdata', {
        params: { 'demo.target_date': '2026-06-03' },
      }),
      configDir: cwd,
    })
    try {
      const interrupted = fakeIo(cwd, [], (abort) => {
        abort()
        return () => {}
      })
      await runCommand(() => seedRunRun({ dir: homeDir }, [], interrupted.io), interrupted.io)
      expect(interrupted.io.exit).toHaveBeenCalledWith(130)
      expect(interrupted.stderr).toContain('the server finishes the operation')
      await vi.waitFor(async () => expect((await server.seed.status()).seeded).not.toBeNull(), { timeout: 30_000 })
    }
    finally {
      await server.close()
    }
  })
})
