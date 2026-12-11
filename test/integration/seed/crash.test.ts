import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { swapPaths } from '../../../src/home/index.ts'
import { localDir } from '../../../src/seed/adapters/localDir.ts'
import { withTempInstance } from '../../../src/transfer/index.ts'
import { startTestServer } from '../../helpers/server.ts'
import { harness, HEAVY_TIMEOUT_MS, rejection, seedDirs } from './helpers.ts'

const CHILD = fileURLToPath(new URL('../../helpers/seedChild.ts', import.meta.url))
const FIXTURE = join(import.meta.dirname, '../../fixtures/seed/basic')

afterAll(() => seedDirs.cleanup())

function isAlive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  }
  catch {
    return false
  }
}

function runChild(args: string[]) {
  return new Promise<NodeJS.Signals | null>((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD, ...args], {
      stdio: ['ignore', 'ignore', 'inherit'],
    })
    child.on('error', reject)
    child.on('exit', (_code, signal) => resolve(signal))
  })
}

async function oldHome() {
  const root = await seedDirs.create('crash')
  const homeDir = join(root, 'home')
  const dataDir = join(homeDir, 'data')
  const configDir = join(root, 'project')
  await mkdir(homeDir)
  await mkdir(configDir)
  await cp(FIXTURE, join(configDir, 'testdata'), { recursive: true })
  await withTempInstance({ dataDir }, async ({ pglite }) => {
    await pglite.exec(`CREATE TABLE old_data (value text); INSERT INTO old_data VALUES ('old')`)
  })
  return { homeDir, dataDir, configDir }
}

/** `old`, `new`, or a description of what is wrong. */
async function contents(dataDir: string) {
  return withTempInstance({ dataDir }, async ({ pglite }) => {
    const { rows } = await pglite.query<{ old: string | null, items: string | null }>(`SELECT to_regclass('public.old_data')::text AS old, to_regclass('demo.item')::text AS items`)
    const row = rows[0]
    if (row?.old !== null && row?.items === null) {
      const values = await pglite.query<{ value: string }>('SELECT value FROM old_data')
      return values.rows.map(value => value.value).join() === 'old'
        ? 'old'
        : 'incomplete old'
    }
    if (row?.old === null && row.items !== null) {
      const count = await pglite.query<{ count: number }>('SELECT count(*)::int AS count FROM demo.item')
      return count.rows[0]?.count === 3
        ? 'new'
        : 'incomplete new'
    }
    return 'mixed'
  })
}

describe('seed crash recovery', () => {
  it.each([
    ['apply', 'old'],
    ['after', 'old'],
    ['swap', 'old or new'],
    ['@pre-seed', 'old'],
    ['@seed', 'new'],
  ])('killed at %s: the next start has the %s data and no staged leftovers', { timeout: HEAVY_TIMEOUT_MS }, async (killAt, expected) => {
    const { homeDir, dataDir, configDir } = await oldHome()
    try {
      expect(await runChild([homeDir, dataDir, configDir, killAt])).toBe('SIGKILL')
      if (killAt === 'apply')
        expect(existsSync(swapPaths(dataDir).work)).toBe(true)

      const server = await startTestServer({ dir: homeDir, dataDir })
      await server.close()

      const found = await contents(dataDir)
      if (expected === 'old or new')
        expect(['old', 'new']).toContain(found)
      else
        expect(found).toBe(expected)
      expect(existsSync(swapPaths(dataDir).work)).toBe(false)
    }
    finally {
      // SIGKILL leaves the parent no chance to stop the after command; end it here.
      if (killAt === 'after') {
        const pid = Number(await readFile(join(configDir, 'after.pid'), 'utf8').catch(() => '0'))
        if (pid > 0 && isAlive(pid))
          process.kill(pid, 'SIGKILL')
      }
    }
    expect((await readdir(homeDir)).filter(name => /partial|\.tmp|next|previous/.test(name))).toEqual([])
  })
})

describe('seed abort', () => {
  it('aborting during after kills the after command', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    let pidFile = ''
    const controller = new AbortController()
    const target = await harness({
      initial: `CREATE TABLE old_data (value text); INSERT INTO old_data VALUES ('old')`,
      definition: seedOptions => localDir('./testdata', {
        ...seedOptions,
        after: [
          process.execPath,
          '-e',
          'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 30000)',
          pidFile,
        ],
      }),
      prepare: async (seedDir) => {
        pidFile = join(seedDir, '..', 'after.pid')
        await writeFile(pidFile, '')
      },
    })
    try {
      const running = target.service.run({
        confirm: true,
        signal: controller.signal,
        onProgress: (progress) => {
          if (progress.phase === 'after' && progress.done !== undefined)
            controller.abort()
        },
      })
      expect((await rejection(running)).code).toBe('ABORTED')
      const pid = Number(await readFile(pidFile, 'utf8'))
      expect(pid).toBeGreaterThan(0)
      await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 10_000 })
      expect(await target.query<{ value: string }>('SELECT value FROM old_data')).toEqual([
        { value: 'old' },
      ])
    }
    finally {
      await target.close()
    }
  })
})

describe('seed with other transfers', () => {
  it('a running transfer makes a seed BUSY; a seed keeps an active capture; export --since @seed writes the changes', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      const exporting = target.transfer.export({
        file: join(target.root, 'busy.tgz'),
      })
      expect((await rejection(target.service.run())).code).toBe('BUSY')
      await exporting

      await target.transfer.captureStart()
      await target.service.run({ confirm: true })
      expect(await target.transfer.captureStatus()).not.toBeNull()

      await target.exec(`INSERT INTO demo.item (id, due) VALUES (99, '2026-06-04')`)
      const delta = join(target.root, 'since-seed.sql')
      const result = await target.transfer.export({ file: delta, since: '@seed' })
      expect(result.changes).toEqual([
        {
          table: 'demo.item',
          inserted: 1,
          updated: 0,
          deleted: 0,
        },
      ])
      expect(await readFile(delta, 'utf8')).toContain('99')
    }
    finally {
      await target.close()
    }
  })
})
