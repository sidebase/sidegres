import type { Scope } from './process.ts'
import type { Target } from './targets.ts'
import assert from 'node:assert/strict'
import { access, cp, readdir, readFile, realpath, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import process from 'node:process'
import { join } from 'pathe'
import { z } from 'zod'
import { prepareFixture } from '../../test/prisma/prepare.ts'
import { rssMb, until } from './process.ts'
import { baseEnv, freePort, root } from './targets.ts'

export const fixtureSource = join(root, 'test/prisma/nuxt')
const generated = new Set([
  'node_modules',
  '.nuxt',
  '.output',
  'prisma',
  'generated',
])
const deadUrl = 'postgresql://postgres@127.0.0.1:1/postgres'
const statusSchema = z.object({
  count: z.number(),
  id: z.string(),
  total: z.number(),
  idle: z.number(),
  waiting: z.number(),
  revision: z.string(),
})
export const postsSchema = z.array(z.object({
  id: z.number(),
  title: z.string(),
  body: z.string().nullable(),
  published: z.boolean(),
  createdAt: z.iso.datetime(),
  author: z.object({
    email: z.string(),
    role: z.string(),
  }),
  tags: z.array(z.object({
    label: z.string(),
  })),
}))
const written = z.object({
  id: z.number(),
  email: z.string(),
  createdAt: z.iso.datetime(),
})

async function cachedSchemaEngine(useDocker: boolean) {
  const override = process.env.PRISMA_SCHEMA_ENGINE_BINARY
  if (!useDocker || process.platform !== 'linux' || (override && !override.startsWith('/nix/store/'))) {
    return override
  }
  const require = createRequire(await realpath(join(fixtureSource, 'node_modules/prisma/package.json')))
  const hash = z.object({
    enginesVersion: z.string().regex(/^[a-f0-9]{40}$/),
  }).parse(require('@prisma/engines')).enginesVersion
  const platform = process.arch === 'arm64'
    ? 'linux-arm64-openssl-3.0.x'
    : 'debian-openssl-3.0.x'
  const path = join(root, 'test/.tmp/prisma-run/docker-home/.cache/prisma/master', hash, platform, 'schema-engine')
  return await access(path).then(() => path, () => override)
}

export async function fixture(scope: Scope, dir: string, useDockerEngine: boolean) {
  await cp(fixtureSource, dir, {
    recursive: true,
    filter: path => !generated.has(path.slice(fixtureSource.length + 1).split('/')[0] ?? ''),
  })
  await symlink(join(fixtureSource, 'node_modules'), join(dir, 'node_modules'), 'junction')
  await prepareFixture(dir)
  const schemaEngine = await cachedSchemaEngine(useDockerEngine)

  function env(target?: Target) {
    return {
      ...baseEnv,
      PRISMA_SCHEMA_ENGINE_BINARY: schemaEngine,
      DATABASE_URL: target?.url ?? deadUrl,
      SHADOW_DATABASE_URL: target?.shadowUrl,
      PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION: undefined,
      NUXT_DATABASE_URL: target?.url,
      NUXT_DATABASE_SCHEMA: target?.schema,
    }
  }

  const prismaBin = join(dir, 'node_modules/prisma/build/index.js')
  const nuxtBin = join(dir, 'node_modules/nuxt/bin/nuxt.mjs')
  const command = (label: string, bin: string, args: string[], target?: Target) =>
    scope.command(label, process.execPath, [bin, ...args], {
      cwd: dir,
      env: env(target),
    }, 180_000)
  const prisma = (label: string, args: string[], target?: Target) => command(label, prismaBin, args, target)
  const migrations = join(dir, 'prisma/migrations')
  const schema = join(dir, 'prisma/schema.prisma')
  await command('nuxt-prepare', nuxtBin, ['prepare'])
  await prisma('prisma-generate', ['generate'])
  return {
    dir,
    migrations,
    schema,
    prisma,
    prismaBin,
    generate: () => prisma('prisma-generate', ['generate']),
    async resetOwned(target: Target, method: 'migrate' | 'push', schemaPath?: string) {
      assert.ok(target.spec.kind !== 'url' && target.stop && target.restart, 'Resets require a runner-owned target')
      const args = method === 'migrate'
        ? ['migrate', 'reset', '--force']
        : [
            'db',
            'push',
            '--force-reset',
            '--accept-data-loss',
          ]
      await scope.command(`fixture-reset-${method}`, process.execPath, [
        prismaBin,
        ...args,
        ...(schemaPath
          ? ['--schema', schemaPath]
          : []),
      ], {
        cwd: dir,
        env: {
          ...env(target),
          PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION: 'Run the verification workflow including resets of its disposable fixture database.',
        },
      })
    },
    async typecheck() {
      await command('nuxt-typecheck', nuxtBin, ['typecheck'])
    },
    async build() {
      await command('nuxt-build', nuxtBin, ['build'])
    },
    async seed(label: string, target: Target) {
      await prisma(`${label}-seed`, ['db', 'seed'], target)
    },
    async app(label: string, target: Target, pool: number, production = false) {
      const port = await freePort()
      const endpoint = `http://127.0.0.1:${port}`
      const appEnv = {
        ...env(target),
        DATABASE_URL: undefined,
        SHADOW_DATABASE_URL: undefined,
        NUXT_POOL_SIZE: String(pool),
        HOST: '127.0.0.1',
        PORT: String(port),
        NODE_ENV: production ? 'production' : 'development',
      }
      const child = scope.launch(label, process.execPath, production
        ? [
            join(dir, '.output/server/index.mjs'),
          ]
        : [
            nuxtBin,
            'dev',
            '--host',
            '127.0.0.1',
            '--port',
            String(port),
          ], { cwd: dir, env: appEnv })
      function check() {
        child.check()
        target.check()
      }
      async function request(path: string, options?: RequestInit) {
        check()
        scope.signal.throwIfAborted()
        return fetch(endpoint + path, {
          ...options,
          signal: AbortSignal.any([
            scope.signal,
            AbortSignal.timeout(5_000),
          ]),
        })
      }
      async function json(path: string, options?: RequestInit, status = 200) {
        const response = await request(path, options)
        const body: unknown = await response.json().catch(() => null)
        assert.equal(response.status, status, `${path} returned ${response.status}: ${JSON.stringify(body).slice(0, 300)}`)
        return body
      }
      async function work(input: object, status = 200) {
        return json('/api/work', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input),
        }, status)
      }
      async function status() {
        return statusSchema.parse(await json('/api/status'))
      }
      async function wait(label: string, predicate: (value: z.infer<typeof statusSchema>) => boolean = () => true) {
        return until(scope, label, 90_000, async () => {
          const value = await status().catch(() => undefined)
          return value && predicate(value)
            ? value
            : undefined
        }, check)
      }
      try {
        await wait(`${label} HTTP readiness`)
      }
      catch (error) {
        await child.stop()
        throw error
      }
      return {
        check,
        meta: () => json('/api/meta'),
        wait,
        request,
        work,
        status,
        rss: () => rssMb(child.pid),
        posts: async (query = '') => postsSchema.parse(await json(`/api/posts${query}`)),
        write: async (token: string) => written.parse(await work({ action: 'write', token })),
        async stop() {
          child.check()
          const exit = await child.stop()
          assert.ok(exit.code === 0 || exit.signal === 'SIGTERM', `${label} shut down with ${exit.signal ?? exit.code}`)
        },
      }
    },
  }
}

export type Fixture = Awaited<ReturnType<typeof fixture>>
export type App = Awaited<ReturnType<Fixture['app']>>

async function scanAssets(dir: string, needle: string): Promise<boolean> {
  const files = await readdir(dir, { withFileTypes: true })
  for (const file of files) {
    const path = join(dir, file.name)
    if (file.isDirectory()
      ? await scanAssets(path, needle)
      : (await readFile(path)).includes(needle)) {
      return true
    }
  }
  return false
}

export async function assertApp(app: App, privateUrl: string, assets?: string) {
  const posts = await app.posts('?take=1')
  const first = posts[0]
  assert.equal(posts.length, 1)
  assert.equal(first?.title, 'Sidegres seed A')
  assert.equal(first?.body, null)
  assert.equal(first?.published, true)
  assert.equal(first?.author.role, 'ADMIN')
  assert.equal(first?.tags[0]?.label, 'fixture')
  assert.equal((await app.posts('?skip=1&take=1'))[0]?.title, 'Sidegres seed B')
  const response = await app.request('/')
  assert.equal(response.status, 200)
  const html = await response.text()
  assert.match(html, /<li[^>]*>\s*Sidegres seed A\s*<\/li>/)
  const url = new URL(privateUrl)
  for (const secret of [privateUrl, url.password].filter(Boolean)) {
    assert.ok(!html.includes(secret), 'database credentials appeared in rendered HTML')
    if (assets) {
      assert.ok(!await scanAssets(assets, secret), 'database credentials appeared in public assets')
    }
  }
  return z.number().parse(first?.id)
}
