import type { Running, Scope } from './process.ts'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import process from 'node:process'
import { join } from 'pathe'
import pg from 'pg'
import { z } from 'zod'
import { rssMb, until } from './process.ts'

export const root = join(import.meta.dirname, '../..')
export const schemaDir = join(root, 'test/prisma/schema')
export const benchmarkMigrations = [
  '20260101000100_create_users',
  '20260101000200_create_posts',
  '20260101000300_create_tags',
]

export interface TargetSpec {
  label: string
  kind: 'sidegres' | 'docker' | 'url'
  binary?: string
  image?: string
  url?: string
  sync: boolean
  useDiskCommitDefault?: boolean
  autoCreateExtension?: boolean
  borrowAfterMs?: number
}

export interface Target {
  spec: TargetSpec
  url: string
  schema: string
  version: string
  imageId?: string
  coldMs?: number
  shadowUrl?: string
  serverLogFile?: string
  cli?: (name: string, args: string[]) => Promise<string>
  check: () => void
  inspect: () => Promise<void>
  rss: () => Promise<number | null>
  stop?: (kill?: boolean) => Promise<void>
  restart?: () => Promise<number>
  dispose: () => Promise<void>
}

const ambient = /^(?:SIDEGRES_|NUXT_|NITRO_|DATABASE_URL$|DIRECT_DATABASE_URL$|SHADOW_DATABASE_URL$|HOST$|PORT$)/
export const baseEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !ambient.test(name))),
  CHECKPOINT_DISABLE: '1',
  DO_NOT_TRACK: '1',
  NUXT_TELEMETRY_DISABLED: '1',
  PRISMA_HIDE_UPDATE_MESSAGE: '1',
}

export async function withDb<T>(url: string, run: (db: pg.Client) => Promise<T>, connectionTimeoutMillis = 800) {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis, query_timeout: 5_000 })
  client.on('error', () => {})
  try {
    await client.connect()
    return await run(client)
  }
  finally {
    await client.end().catch(() => {})
  }
}

function serverState(url: string) {
  return withDb(url, async (db) => {
    const { rows } = await db.query<{ server_version: string, synchronous_commit: string }>(`
      SELECT current_setting('server_version') AS server_version,
             current_setting('synchronous_commit') AS synchronous_commit
    `)
    return z.object({
      server_version: z.string(),
      synchronous_commit: z.string(),
    }).parse(rows[0])
  })
}

export async function freePort() {
  const server = createServer()
  return new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(error => error
        ? reject(error)
        : resolve(z.object({
            port: z.number(),
          }).parse(address).port))
    })
  })
}

function pgUrl(port: number, password?: string, db = 'postgres') {
  const url = new URL(`postgresql://postgres@127.0.0.1:${port}/${db}`)
  if (password !== undefined) {
    url.password = password
  }
  return url.toString()
}

async function ready(scope: Scope, url: string, check?: () => void, sync?: boolean) {
  const state = await until(scope, 'PostgreSQL query', 30_000, () => serverState(url).catch(() => undefined), check)
  if (sync !== undefined && state.synchronous_commit !== (sync ? 'on' : 'off')) {
    throw new Error(`Expected synchronous_commit=${sync ? 'on' : 'off'}, got ${state.synchronous_commit}`)
  }
  return state.server_version
}

export async function openTarget(scope: Scope, spec: TargetSpec, dir: string, id: string): Promise<Target> {
  await mkdir(dir, { recursive: true })
  const startTime = performance.now()
  if (spec.kind === 'sidegres') {
    let port = 0
    const binary = z.string().parse(spec.binary)
    const home = join(dir, 'home')
    let child: Running | undefined
    const cli = (name: string, args: string[]) => scope.command(`${id}-${name}`, process.execPath, [binary, ...args, '--dir', home], { cwd: dir, env: baseEnv })
    function check() {
      child?.check()
    }
    async function start() {
      const at = performance.now()
      child = scope.launch(`${id}-server`, process.execPath, [
        binary,
        'start',
        '--dir',
        home,
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--extension',
        'pg_trgm',
        ...(spec.autoCreateExtension
          ? ['--auto-create-extension']
          : []),
        ...(spec.borrowAfterMs === undefined
          ? []
          : [
              '--borrow-ms',
              String(spec.borrowAfterMs),
            ]),
        '--no-interactive',
        '--no-splash',
        '--log-level',
        'info',
        ...(spec.useDiskCommitDefault
          ? []
          : [
              spec.sync ? '--sync-commit' : '--no-sync-commit',
            ]),
      ], { cwd: dir, env: baseEnv })
      port = await child.waitForOutput('Sidegres listening banner', 30_000, (output) => {
        const value = /^listening on port (\d+)\r?$/m.exec(output)?.[1]
        return value === undefined
          ? undefined
          : Number(value)
      })
      const serverVersion = await ready(scope, pgUrl(port), check, spec.sync)
      return { ms: performance.now() - at, serverVersion, serverLogFile: child.logFile }
    }
    async function stop(kill = false) {
      const current = child
      if (current === undefined) {
        return
      }
      if (!kill) {
        current.check()
      }
      const exit = await current.stop(kill ? 'SIGKILL' : 'SIGTERM')
      child = undefined
      if (kill
        ? exit.signal !== 'SIGKILL'
        : exit.code !== 0) {
        throw new Error(`${id} stopped with ${exit.signal ?? exit.code}`)
      }
    }
    try {
      const { serverVersion, serverLogFile } = await start()
      return {
        spec,
        url: pgUrl(port),
        schema: 'public',
        version: serverVersion,
        coldMs: performance.now() - startTime,
        shadowUrl: pgUrl(port, undefined, 'prisma-shadow'),
        serverLogFile,
        cli,
        check,
        rss: () => rssMb(child?.pid),
        inspect: async () => check(),
        stop,
        restart: async () => (await start()).ms,
        dispose: async () => { await child?.stop() },
      }
    }
    catch (error) {
      await child?.stop()
      throw error
    }
  }

  if (spec.kind === 'docker') {
    const name = `sidegres-verify-${randomUUID()}`
    const port = await freePort()
    const password = randomUUID()
    scope.hide(password)
    const image = z.string().parse(spec.image)
    const docker = (suffix: string, args: string[], cleanup = false) =>
      scope.command(`${id}-docker-${suffix}`, 'docker', args, { env: baseEnv }, 120_000, cleanup)
    const dispose = async () => {
      try {
        await docker('server', ['logs', '--tail', '200', name], true).catch(() => {})
        await docker('remove', ['rm', '-f', '-v', name], true)
      }
      catch (error) {
        if (!(error instanceof Error && error.message.includes('No such container'))) {
          throw error
        }
      }
    }
    try {
      await docker('run', [
        'run',
        '-d',
        '--name',
        name,
        '--label',
        'sidegres.verify=true',
        '-p',
        `127.0.0.1:${port}:5432`,
        '-e',
        `POSTGRES_PASSWORD=${password}`,
        image,
        '-c',
        `synchronous_commit=${spec.sync ? 'on' : 'off'}`,
      ])
      const imageId = (await docker('image', [
        'inspect',
        '--format',
        '{{.Image}}',
        name,
      ])).trim()
      const url = pgUrl(port, password)
      const serverVersion = await ready(scope, url, undefined, spec.sync)
      return {
        spec,
        url,
        schema: 'public',
        version: serverVersion,
        imageId,
        coldMs: performance.now() - startTime,
        check() {},
        async inspect() {
          const running = await docker('inspect', [
            'inspect',
            '--format',
            '{{.State.Running}}',
            name,
          ])
          if (running.trim() !== 'true') {
            throw new Error(`${id} PostgreSQL container exited unexpectedly`)
          }
        },
        async rss() {
          const result = await docker('rss', [
            'stats',
            '--no-stream',
            '--format',
            '{{.MemUsage}}',
            name,
          ])
          const match = /^([\d.]+)(KiB|MiB|GiB)\s/.exec(result.trim())
          const multiplier = match?.[2] === 'GiB'
            ? 1024
            : match?.[2] === 'KiB'
              ? 1 / 1024
              : 1
          return match
            ? Number(match[1]) * multiplier
            : null
        },
        async stop(kill = false) {
          await docker('stop', kill
            ? ['kill', name]
            : ['stop', '--timeout', '5', name])
        },
        async restart() {
          const at = performance.now()
          await docker('restart', ['start', name])
          await ready(scope, url, undefined, spec.sync)
          return performance.now() - at
        },
        dispose,
      }
    }
    catch (error) {
      await dispose()
      throw error
    }
  }

  const url = z.string().parse(spec.url)
  const serverVersion = await ready(scope, url)
  const sync = await withDb(url, async db => (await db.query<{ synchronous_commit: string }>('SHOW synchronous_commit')).rows[0]?.synchronous_commit !== 'off')
  const schema = `sidegres_verify_${randomUUID().replaceAll('-', '')}`
  const identifier = pg.escapeIdentifier(schema)
  await withDb(url, db => db.query(`CREATE SCHEMA ${identifier}`))
  const dispose = async () => {
    await withDb(url, db => db.query(`DROP SCHEMA ${identifier} CASCADE`))
  }
  try {
    await withDb(url, async (db) => {
      await db.query('BEGIN')
      await db.query(`SET LOCAL search_path TO ${identifier}`)
      for (const name of benchmarkMigrations) {
        await db.query(await readFile(join(schemaDir, 'migrations', name, 'migration.sql'), 'utf8'))
      }
      await db.query('COMMIT')
    })
  }
  catch (error) {
    await dispose()
    throw error
  }
  return {
    spec: { ...spec, sync },
    url,
    schema,
    version: serverVersion,
    dispose,
    check() {},
    inspect: async () => { await serverState(url) },
    rss: async () => null,
  }
}
