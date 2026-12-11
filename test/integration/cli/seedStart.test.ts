import type { StartConfirm } from '../../../src/cli/startSeed.ts'
import type { InternalCreateServerOptions } from '../../../src/createServer.ts'
import type { Logger } from '../../../src/logger.ts'
import { existsSync } from 'node:fs'
import { cp, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { createStartSeedUi, seedBannerInfo, seedBannerValue } from '../../../src/cli/startSeed.ts'
import { callControl } from '../../../src/control/index.ts'
import { createServer } from '../../../src/createServer.ts'
import { SidegresError } from '../../../src/errors.ts'
import { controlSocketPath } from '../../../src/home/index.ts'
import { localDir } from '../../../src/index.ts'
import { SKIPPED_NOT_EMPTY_MESSAGE } from '../../../src/seed/index.ts'
import { killCliServers, queryCli, spawnCli } from '../../helpers/cli.ts'
import { textSink } from '../../helpers/fakeTty.ts'
import { tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('cli-seed-start')
const servers: Array<{ close: () => Promise<void> }> = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()))
  await killCliServers()
})
afterAll(dirs.cleanup)

const FIXTURE = fileURLToPath(new URL('../../fixtures/seed/basic', import.meta.url))
const HEAVY_TIMEOUT_MS = 120_000
const LABEL = 'local:./testdata'
const VERSION = 'v2026.01.05-test'

function recordingLogger() {
  const lines: string[] = []
  const warnings: string[] = []
  const noop = () => {}
  const logger: Logger = {
    debug: noop,
    info: (message: string) => {
      lines.push(message)
    },
    warn: (message: string) => {
      lines.push(message)
      warnings.push(message)
    },
    error: (message: string) => {
      lines.push(message)
    },
  }
  return { logger, lines, warnings }
}

async function start(options: InternalCreateServerOptions) {
  const server = await createServer({
    port: 0,
    hosts: ['127.0.0.1'],
    ...options,
  })
  servers.push(server)
  return server
}

/** A home with one user table and two rows that did not come from a seed. */
async function homeWithData() {
  const root = await dirs.create('home')
  const configDir = join(root, 'project')
  await cp(FIXTURE, join(configDir, 'testdata'), { recursive: true })
  const dir = join(root, 'home')
  const server = await createServer({
    dir,
    port: 0,
    hosts: ['127.0.0.1'],
  })
  try {
    await queryCli(server.port, 'CREATE TABLE demo_existing (id int); INSERT INTO demo_existing VALUES (1), (2)')
  }
  finally {
    await server.close()
  }
  return { dir, configDir }
}

function seedUi(tty: boolean) {
  const output = textSink()
  const progress = textSink()
  const handOff = vi.fn()
  const asked: StartConfirm[] = []
  let reply: (answer: boolean | null) => void = () => {}
  const ui = createStartSeedUi({
    output,
    progress,
    tty,
    signal: new AbortController().signal,
    handOff,
    confirm: question => new Promise((resolve) => {
      asked.push(question)
      reply = resolve
    }),
  })
  return {
    ui,
    asked,
    answer: (value: boolean) => reply(value),
    output,
    progress,
    handOff,
  }
}

describe('start: startup seed prompt', () => {
  it.each([
    {
      answer: 'y',
      action: 'seeded',
      banner: `${LABEL} ${VERSION}`,
      existing: 0,
    },
    {
      answer: 'n',
      action: 'skipped-not-empty',
      banner: `${LABEL} · not seeded`,
      existing: 2,
    },
  ])('on a terminal, answer $answer → $action', { timeout: HEAVY_TIMEOUT_MS }, async ({ answer, action, banner, existing }) => {
    const { dir, configDir } = await homeWithData()
    const { ui, asked, answer: reply, progress, handOff } = seedUi(true)
    const { logger, warnings } = recordingLogger()
    const pending = start({
      dir,
      configDir,
      logger,
      seed: localDir('./testdata'),
      onSeedProgress: ui.onSeedProgress,
      ...(ui.seedConfirm === undefined
        ? {}
        : { seedConfirm: ui.seedConfirm }),
      deferSeedHints: true,
    })
    await vi.waitFor(() => expect(asked).toHaveLength(1), { timeout: 60_000, interval: 20 })
    expect(asked[0]).toEqual({
      title: `Replace the database with ${LABEL} ${VERSION}?`,
      details: ['It has 1 table and 2 rows that did not come from a seed', 'Your data is kept as @pre-seed'],
    })
    expect(handOff).toHaveBeenCalledOnce()
    reply(answer === 'y')
    const server = await pending
    ui.finish()
    expect(server.seedStartup?.action).toBe(action)
    // A refusal is shown by the caller (◇ Seed cancelled), not logged.
    if (action === 'skipped-not-empty')
      expect(server.seedStartup).toMatchObject({ refused: true })
    expect(warnings).toEqual([])
    expect(progress.text).toContain('  resolving seed\n')
    if (action === 'seeded') {
      expect(progress.text).toContain('  applying SQL statements')
      expect(progress.text).toContain('  saving snapshot @pre-seed')
    }
    const counted = await queryCli(server.port, `SELECT count(*)::int AS count FROM information_schema.tables WHERE table_name = 'demo_existing'`)
    expect(counted.rows).toEqual([
      {
        count: existing === 0
          ? 0
          : 1,
      },
    ])
    expect(seedBannerValue(await seedBannerInfo(server, 'refresh', LABEL))).toBe(banner)
  })

  it('without a terminal: refuses with the warning and starts with the existing data', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const { dir, configDir } = await homeWithData()
    const { ui, progress, handOff } = seedUi(false)
    const { logger, warnings } = recordingLogger()
    const server = await start({
      dir,
      configDir,
      logger,
      seed: localDir('./testdata'),
      onSeedProgress: ui.onSeedProgress,
    })
    expect(server.seedStartup).toEqual({ action: 'skipped-not-empty', message: SKIPPED_NOT_EMPTY_MESSAGE })
    expect(warnings).toEqual([SKIPPED_NOT_EMPTY_MESSAGE])
    expect(handOff).not.toHaveBeenCalled()
    expect(progress.text).toBe('')
    expect((await queryCli(server.port, 'SELECT count(*)::int AS count FROM demo_existing')).rows).toEqual([
      { count: 2 },
    ])
  })

  it('control seed.run with confirmed false never asks the server terminal', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const { dir, configDir } = await homeWithData()
    const seedConfirm = vi.fn(async () => true)
    const server = await start({
      dir,
      configDir,
      seed: localDir('./testdata'),
      seedAuto: false,
      seedConfirm,
    })
    const error = await callControl(controlSocketPath(server.homeDir), 'seed.run', { confirmed: false }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SidegresError)
    expect(error).toMatchObject({
      code: 'SEED_DATA_PRESENT',
      details: { tableCount: 1, rowCount: 2, label: LABEL },
    })
    expect(seedConfirm).not.toHaveBeenCalled()
    await expect(server.seed.run()).resolves.toMatchObject({ operation: 'seed', preSeedSnapshot: true })
    expect(seedConfirm).toHaveBeenCalledOnce()
  })

  it('logs a startup hint unless the caller defers it', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const { dir, configDir } = await homeWithData()
    const first = await createServer({
      dir,
      port: 0,
      hosts: ['127.0.0.1'],
      configDir,
      seed: localDir('./testdata'),
      seedAuto: false,
    })
    await first.seed.run({ confirm: true })
    await first.close()
    const message = 'seed source changed (local:./testdata → local:./other); run sidegres seed to switch'
    for (const deferSeedHints of [false, true]) {
      const { logger, lines } = recordingLogger()
      const server = await start({
        dir,
        configDir,
        logger,
        seed: localDir('./other'),
        deferSeedHints,
      })
      expect(server.seedStartup).toEqual({
        action: 'hint',
        message,
        summary: message.replace(/; run sidegres .*$/, ''),
      })
      expect(lines.includes(message)).toBe(!deferSeedHints)
      await server.close()
      servers.pop()
    }
  })
})

describe('start: Ctrl+C during the startup seed (built CLI)', () => {
  it('stops the seed, never listens and exits 130', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const cwd = await dirs.create('interrupt')
    const marker = join(cwd, 'applying')
    await writeFile(join(cwd, 'sidegres.config.mjs'), [
      `import { writeFileSync } from 'node:fs'`,
      `import { defineConfig, defineSeed } from '@sidebase/sidegres'`,
      `export default defineConfig({`,
      `  seed: defineSeed({`,
      `    label: 'acme/app-testdata',`,
      `    resolve: async () => ({ dir: '.', version: 'v1' }),`,
      `    apply: async (ctx) => {`,
      `      writeFileSync(${JSON.stringify(marker)}, '')`,
      `      await new Promise((resolve) => {`,
      `        const timer = setTimeout(resolve, 60_000)`,
      `        ctx.signal.addEventListener('abort', () => { clearTimeout(timer); resolve() })`,
      `      })`,
      `      await ctx.db.exec('CREATE TABLE demo_late (id int)')`,
      `    },`,
      `  }),`,
      `})`,
    ].join('\n'))
    const { child, result } = spawnCli([
      'start',
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--memory',
      '--no-interactive',
    ], { cwd })
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 60_000, interval: 50 })
    child.kill('SIGINT')
    const exit = await result
    expect(exit.code).toBe(130)
    expect(exit.stdout).toContain('SIGINT received, shutting down')
    expect(exit.stdout).not.toMatch(/listening on port/)
  })
})
