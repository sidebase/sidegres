import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { join } from 'pathe'
import pg from 'pg'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { callControl } from '../../../src/control/index.ts'
import { controlSocketPath } from '../../../src/home/index.ts'
import { killCliServers, runCli, startCli } from '../../helpers/cli.ts'
import { tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('cli-config')
afterEach(killCliServers)
afterAll(dirs.cleanup)

describe('cli: settings', () => {
  it('loads a config that imports defineConfig from sidegres without a local install', async () => {
    // Outside the repo: inside it, Node's package self-reference would resolve `sidegres` anyway.
    const cwd = await mkdtemp(join(process.env.SIDEGRES_TEST_SYSTEM_TMPDIR ?? tmpdir(), 'sidegres-global-config-'))
    try {
      await writeFile(join(cwd, 'sidegres.config.ts'), [
        `import { defineConfig } from '@sidebase/sidegres'`,
        `export default defineConfig({ mainDatabaseAliases: ['app'] })`,
      ].join('\n'))
      const { port } = await startCli(['--memory'], { cwd })
      const client = new pg.Client({ connectionString: `postgres://postgres@127.0.0.1:${port}/app` })
      await client.connect()
      try {
        expect((await client.query('SELECT 1 AS n')).rows).toEqual([
          { n: 1 },
        ])
      }
      finally {
        await client.end()
      }
    }
    finally {
      await killCliServers()
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('passes a configured seed to the server, resolved against the config directory', { timeout: 90_000 }, async () => {
    const cwd = await mkdtemp(join(process.env.SIDEGRES_TEST_SYSTEM_TMPDIR ?? tmpdir(), 'sidegres-seed-config-'))
    try {
      const configDir = join(cwd, 'conf')
      await cp(join(import.meta.dirname, '../../fixtures/seed/basic'), join(configDir, 'testdata'), { recursive: true })
      await writeFile(join(configDir, 'custom.ts'), [
        `import { defineConfig, localDir } from '@sidebase/sidegres'`,
        `export default defineConfig({ seed: localDir('./testdata', { params: { 'demo.target_date': '2026-06-03' } }) })`,
      ].join('\n'))
      const homeDir = join(cwd, 'home')
      await startCli([
        '--dir',
        homeDir,
        '--config',
        'conf/custom.ts',
      ], { cwd })
      const socket = controlSocketPath(homeDir)
      expect(await callControl(socket, 'seed.status', {})).toMatchObject({
        configured: true,
        label: 'local:./testdata',
        seeded: {
          version: 'v2026.01.05-test',
          params: { 'demo.target_date': '2026-06-03' },
        },
      })
      expect(await callControl(socket, 'seed.run', { confirmed: true })).toMatchObject({ operation: 'seed', tableCount: 2 })
    }
    finally {
      await killCliServers()
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('exits 2 for a seed value that is no seed definition', async () => {
    const cwd = await dirs.create('bad-seed')
    await writeFile(join(cwd, 'sidegres.config.mjs'), 'export default { seed: "acme/app-testdata" }')
    const result = await runCli([
      'start',
      '--memory',
      '--port',
      '0',
      '--no-interactive',
    ], { cwd })
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('seed: expected a seed definition (defineSeed, localDir, githubRelease)')
  })

  it('serves explicitly configured main database aliases', async () => {
    const cwd = await dirs.create('aliases')
    await writeFile(join(cwd, 'sidegres.config.mjs'), 'export default { mainDatabaseAliases: ["app"] }')
    const { port } = await startCli(['--memory'], { cwd })
    const client = new pg.Client({ connectionString: `postgres://postgres@127.0.0.1:${port}/app` })
    await client.connect()
    try {
      expect((await client.query('SELECT 1 AS n')).rows).toEqual([
        { n: 1 },
      ])
    }
    finally {
      await client.end()
    }
  })

  it('exits 2 and lists every invalid setting', async () => {
    const result = await runCli([
      'start',
      '--memory',
      '--port',
      'x',
      '--no-interactive',
    ], {
      env: { SIDEGRES_TX_BORROW_MS: 'soon' },
    })
    expect(result.code).toBe(2)
    expect(result.stderr).toMatch(/^error CONFIG_INVALID/)
    expect(result.stderr).toContain('--port')
    expect(result.stderr).toContain('SIDEGRES_TX_BORROW_MS')
  })

  it('exits 2 for an unknown extension and lists the valid names', async () => {
    const result = await runCli([
      'start',
      '--memory',
      '--port',
      '0',
      '--no-interactive',
      '--extension',
      'nope',
    ])
    expect(result.code).toBe(2)
    expect(result.stderr).toMatch(/error EXTENSION_UNKNOWN: Unknown extension nope\. Valid names: \w+(?:, \w+)*/)
    expect(result.stderr).toContain('pg_trgm')
  })

  it('requires pg_trgm for automatic creation', async () => {
    const result = await runCli([
      'start',
      '--memory',
      '-x',
      'citext',
      '--auto-create-extension',
    ])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('requires pg_trgm in extensions')
  })

  it('installs pg_trgm before readiness and restores it on the same connection after a reset', async () => {
    const { port } = await startCli([
      '--memory',
      '-x',
      'pg_trgm',
      '--auto-create-extension',
    ])
    const client = new pg.Client({
      host: '127.0.0.1',
      port,
      user: 'postgres',
      database: 'postgres',
    })
    await client.connect()
    try {
      expect((await client.query('SELECT similarity(\'hello\', \'hello\') AS score')).rows).toEqual([
        { score: 1 },
      ])
      await client.query('RESET ALL; DROP SCHEMA public CASCADE; CREATE SCHEMA public; CREATE TABLE public.posts (title text); CREATE INDEX ON public.posts USING gin (title gin_trgm_ops)')
      expect((await client.query('SELECT similarity(\'hello\', \'hello\') AS score')).rows).toEqual([
        { score: 1 },
      ])
    }
    finally {
      await client.end()
    }
  })

  it('prints the package.json version', async () => {
    const pkg = z.object({
      version: z.string(),
    }).parse(JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8')))
    for (const args of [
      ['--version'],
      ['status', '--version'],
    ]) {
      const result = await runCli(args)
      expect(result).toMatchObject({ code: 0, stdout: `${pkg.version}\n` })
    }
  })
})
