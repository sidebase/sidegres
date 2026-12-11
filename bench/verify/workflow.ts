import type { App, Fixture } from './fixture.ts'
import type { Scope } from './process.ts'
import type { Target } from './targets.ts'
import assert from 'node:assert/strict'
import { appendFile, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { join } from 'pathe'
import { z } from 'zod'
import { assertApp } from './fixture.ts'
import { until } from './process.ts'
import { baseEnv, freePort, withDb } from './targets.ts'

const schemaTrigramIndex = '  @@index([title(ops: raw("gin_trgm_ops"))], type: Gin)\n'

export async function deploy(fixture: Fixture, target: Target, label: string) {
  const start = performance.now()
  await fixture.prisma(`${label}-deploy`, ['migrate', 'deploy'], target)
  return performance.now() - start
}

async function assertPrismaMetadata(app: App, seeded: boolean) {
  const { createdAt } = z.object({
    createdAt: z.iso.datetime(),
  }).parse((await app.posts('?take=1'))[0])
  assert.deepEqual(await app.meta(), seeded
    ? [
        {
          amount: '12.35',
          payload: { ready: true },
          rev: '9007199254740993',
          bytes: 'abcd',
          seenAt: createdAt,
        },
      ]
    : [])
}

async function present(target: Target, token: string) {
  return withDb(target.url, async (db) => {
    const result = await db.query<{ count: string }>('SELECT count(*) FROM "User" WHERE email = $1', [`${token}@verify.invalid`])
    return Number(result.rows[0]?.count)
  })
}

async function duringReads(app: App, run: () => Promise<unknown>) {
  const controller = new AbortController()
  let count = 0
  const loop = (async () => {
    while (!controller.signal.aborted) {
      await app.posts('?take=1')
      count++
    }
  })().then(() => null, (error: unknown) => error)
  try {
    await run()
  }
  finally {
    controller.abort()
    await loop
  }
  const error = await loop
  if (error) {
    throw error
  }
  assert.ok(count > 0, 'no requests completed during migration')
  return count
}

async function studio(scope: Scope, fixture: Fixture, target: Target, app: App, postId: number) {
  const port = await freePort()
  const server = scope.launch('prisma-studio', process.execPath, [
    fixture.prismaBin,
    'studio',
    '--browser',
    'none',
    '--port',
    String(port),
  ], {
    cwd: fixture.dir,
    env: { ...baseEnv, DATABASE_URL: target.url, SHADOW_DATABASE_URL: target.shadowUrl },
  })
  const endpoint = `http://127.0.0.1:${port}`
  async function query(sql: string, parameters: unknown[]) {
    const response = await fetch(`${endpoint}/bff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        procedure: 'query',
        query: { sql, parameters },
      }),
      signal: AbortSignal.timeout(5_000),
    })
    assert.ok(response.ok)
    return z.tuple([
      z.null(),
      z.array(z.object({
        body: z.string().nullable(),
      })),
    ]).parse(await response.json())[1]
  }
  try {
    await until(scope, 'Studio page', 20_000, async () => {
      const html = await fetch(endpoint, {
        signal: AbortSignal.timeout(1_000),
      }).then(response => response.text(), () => '')
      return html.includes('__STUDIO_CONFIG__')
        ? true
        : undefined
    }, server.check)
    const select = 'SELECT "body" FROM "Post" WHERE "id" = $1'
    assert.deepEqual(await query(select, [postId]), [
      { body: null },
    ])
    assert.deepEqual(await query('UPDATE "Post" SET "body" = $1 WHERE "id" = $2 RETURNING "body"', ['edited in Studio', postId]), [
      { body: 'edited in Studio' },
    ])
    assert.equal((await app.posts('?take=1'))[0]?.body, 'edited in Studio')
    await query('UPDATE "Post" SET "body" = NULL WHERE "id" = $1 RETURNING "body"', [postId])
  }
  finally {
    await server.stop()
  }
}

async function schemaWithoutTrigramIndex(fixture: Fixture) {
  const source = await readFile(fixture.schema, 'utf8')
  assert.ok(source.includes(schemaTrigramIndex))
  const schema = join(fixture.dir, 'prisma/schema-push.prisma')
  await writeFile(schema, source.replace(schemaTrigramIndex, ''))
  return schema
}

async function assertPrismaTrigramIndex(target: Target) {
  const result = await withDb(target.url, db => db.query(`
    SELECT public.similarity('test', 'test') = 1 AS active,
      EXISTS (
        SELECT 1 FROM pg_indexes
        WHERE schemaname = 'public' AND indexname = 'Post_title_idx' AND indexdef LIKE '%gin_trgm_ops%'
      ) AS indexed
  `))
  assert.deepEqual(result.rows, [
    { active: true, indexed: true },
  ])
}

async function verifyForceReset(fixture: Fixture, target: Target, app: App, label: string) {
  if (target.spec.autoCreateExtension) {
    await fixture.resetOwned(target, 'push')
    await assertPrismaTrigramIndex(target)
  }
  else {
    await assert.rejects(fixture.resetOwned(target, 'push'), /operator class "gin_trgm_ops" does not exist/)
    await fixture.resetOwned(target, 'push', await schemaWithoutTrigramIndex(fixture))
  }
  assert.equal((await app.wait('Prisma after schema-only reset', value => value.count === 0)).count, 0)
  const history = await withDb(target.url, db => db.query<{ history: string | null }>('SELECT to_regclass(\'public._prisma_migrations\') AS history'))
  assert.equal(history.rows[0]?.history, null)
  await fixture.seed(`${label}-after-push`, target)
  await assertApp(app, target.url)
  await fixture.resetOwned(target, 'migrate')
  await assertPrismaTrigramIndex(target)
  await fixture.seed(`${label}-after-migrate-reset`, target)
  await assertApp(app, target.url)
}

const legacyIndexes = [
  'CREATE INDEX legacy_name_idx ON public."User" USING GIN (name gin_trgm_ops);',
  'CREATE INDEX legacy_name_partial_idx ON public."User" USING GIN (name gin_trgm_ops) WHERE id IS NOT NULL;',
].join('\n')

async function assertLegacyTrigramIndexes(target: Target) {
  await withDb(target.url, async (db) => {
    const active = await db.query(`SELECT public.similarity('test', 'test') = 1 AS active`)
    assert.deepEqual(active.rows, [
      { active: true },
    ])
    const indexes = await db.query<{ name: string, gin: boolean, partial: boolean }>(`
      SELECT c.relname AS name, am.amname = 'gin' AND pg_get_indexdef(i.indexrelid) LIKE '%(name gin_trgm_ops)%' AS gin,
        CASE WHEN i.indpred IS NULL THEN false
          ELSE pg_get_expr(i.indpred, i.indrelid) = '(id IS NOT NULL)' END AS partial
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_am am ON am.oid = c.relam
      WHERE i.indrelid = 'public."User"'::regclass AND c.relname IN ('legacy_name_idx', 'legacy_name_partial_idx')
      ORDER BY c.relname
    `)
    assert.deepEqual(indexes.rows, [
      { name: 'legacy_name_idx', gin: true, partial: false },
      { name: 'legacy_name_partial_idx', gin: true, partial: true },
    ])
  })
}

export async function legacyExtensionWorkflow(fixture: Fixture, target: Target) {
  assert.equal(target.spec.autoCreateExtension, false)
  const extensionFile = join(fixture.migrations, '20260101000000_enable_pg_trgm', 'migration.sql')
  const indexFile = join(fixture.migrations, '20260101000400_add_post_title_trgm_index', 'migration.sql')
  const extension = await readFile(extensionFile, 'utf8')
  const indexes = await readFile(indexFile, 'utf8')
  try {
    await writeFile(extensionFile, 'CREATE EXTENSION "pg_trgm";\n')
    await writeFile(indexFile, `${legacyIndexes}\n`)
    await deploy(fixture, target, 'legacy-fresh')
    await assertLegacyTrigramIndexes(target)

    await fixture.resetOwned(target, 'push', await schemaWithoutTrigramIndex(fixture))
    const extensionAfterPush = await withDb(target.url, db => db.query('SELECT extname FROM pg_extension WHERE extname = \'pg_trgm\''))
    assert.equal(extensionAfterPush.rowCount, 0)
    await withDb(target.url, db => db.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm;\n${legacyIndexes}`))
    await assertLegacyTrigramIndexes(target)

    await fixture.resetOwned(target, 'migrate')
    await assertLegacyTrigramIndexes(target)
    const repeat = await fixture.prisma('legacy-redeploy', ['migrate', 'deploy'], target)
    assert.match(repeat, /No pending migrations/)
  }
  finally {
    await writeFile(extensionFile, extension)
    await writeFile(indexFile, indexes)
  }
}

export async function devWorkflow(scope: Scope, fixture: Fixture, target: Target, record: (name: string, ms: number) => void, onMigration: (path: string) => void) {
  const { cli, restart, stop } = target
  assert.ok(cli && restart && stop && target.shadowUrl)
  const initial = performance.now()
  await fixture.prisma('initial-migrate-dev', ['migrate', 'dev'], target)
  record('migrate_dev_initial', performance.now() - initial)
  await fixture.seed('dev', target)
  const app = await fixture.app('nuxt-dev', target, 10)
  const original = await app.status()
  const postId = await assertApp(app, target.url)
  try {
    assert.deepEqual(await app.work({ action: 'edit', id: postId, body: 'updated' }).then(z.object({
      body: z.string(),
    }).parse), { body: 'updated' })
    await app.work({ action: 'edit', id: postId, body: null })
    const author = await app.write('crud')
    assert.deepEqual(await app.work({ action: 'write', token: 'crud' }, 409), { code: 'P2002' })
    assert.deepEqual(await app.work({ action: 'foreign-key' }, 409), { code: 'P2003' })
    assert.deepEqual(await app.work({ action: 'query-error' }, 422), { code: 'P2010' })
    assert.deepEqual(await app.work({ action: 'write', token: 'rolled-back', rollback: true }), { rolledBack: true })
    assert.equal(await present(target, 'rolled-back'), 0)
    assert.deepEqual(await app.work({ action: 'delete', id: author.id }), { deleted: true })
    assert.equal(await present(target, 'crud'), 0)
    assert.equal(await withDb(target.url, async db => (await db.query('SELECT id FROM "Post" WHERE "authorId" = $1', [author.id])).rowCount), 0)
    const concurrent = await Promise.all(Array.from({ length: 20 }, () => app.status()))
    assert.ok(concurrent.every(sample => sample.id === original.id && sample.total <= 10))
    assert.equal((await app.status()).waiting, 0)

    await studio(scope, fixture, target, app, postId)

    const before = await app.status()
    const route = join(fixture.dir, 'server/api/status.get.ts')
    const source = await readFile(route, 'utf8')
    assert.ok(source.includes('\'initial\''))
    const reloadStarted = performance.now()
    await writeFile(route, source.replace('\'initial\'', '\'reloaded\''))
    const reloaded = await app.wait('Nuxt route reload', value => value.revision === 'reloaded')
    record('nuxt_route_reload', performance.now() - reloadStarted)
    assert.equal(reloaded.count, before.count)
    const afterReload = await Promise.all(Array.from({ length: 10 }, () => app.status()))
    assert.ok(afterReload.every(sample => sample.id === reloaded.id && sample.total <= 10))
    assert.equal((await app.status()).waiting, 0)

    const originalDirs = new Set(await readdir(fixture.migrations))
    await appendFile(fixture.schema, `
model VerificationMeta {
  id      Int      @id
  amount  Decimal  @db.Decimal(12, 2)
  payload Json
  rev     BigInt
  bytes   Bytes
  seenAt  DateTime
}
`)
    const start = performance.now()
    await duringReads(app, () => fixture.prisma('migration-create-only', [
      'migrate',
      'dev',
      '--name',
      'verification_meta',
      '--create-only',
    ], target))
    record('migrate_dev_create_only', performance.now() - start)
    const directory = (await readdir(fixture.migrations)).find(name => !originalDirs.has(name) && name.endsWith('_verification_meta'))
    assert.ok(directory, 'Prisma did not create the requested migration')
    const migration = join(fixture.migrations, directory)
    const sql = join(migration, 'migration.sql')
    assert.match(await readFile(sql, 'utf8'), /CREATE TABLE "VerificationMeta"/)
    assert.equal(await withDb(target.url, async db => (await db.query<{ relation: string | null }>(`SELECT to_regclass('public."VerificationMeta"') AS relation`)).rows[0]?.relation), null)
    await appendFile(sql, `
INSERT INTO "VerificationMeta" ("id", "amount", "payload", "rev", "bytes", "seenAt")
SELECT "id", 12.35, '{"ready":true}', 9007199254740993, decode('abcd', 'hex'), "createdAt"
FROM "User" WHERE "email" = 'seed@verify.invalid';
`)
    const applying = performance.now()
    await duringReads(app, () => fixture.prisma('migration-apply', ['migrate', 'dev'], target))
    record('migrate_dev_apply', performance.now() - applying)
    await assertMetadata(target, true)
    await assertPrismaMetadata(app, true)
    onMigration(migration)
    const shadowProbe = await withDb(target.shadowUrl, db => db.query(`
      SELECT to_regclass('public."User"') AS relation,
        EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') AS active
    `), 10_000)
    assert.deepEqual(shadowProbe.rows, [
      { relation: null, active: false },
    ])

    await withDb(target.url, db => db.query('ALTER TABLE "User" ADD COLUMN "verifyDrift" TEXT'))
    try {
      await assert.rejects(fixture.prisma('migration-drift', [
        'migrate',
        'diff',
        '--from-migrations',
        './prisma/migrations',
        '--to-config-datasource',
        '--exit-code',
      ], target), /failed \(2\)[\s\S]*verifyDrift/)
    }
    finally {
      await withDb(target.url, db => db.query('ALTER TABLE "User" DROP COLUMN "verifyDrift"'))
    }

    await cli('snapshot-save', ['snapshot', 'save', 'workflow'])
    await app.write('after-snapshot')
    await cli('snapshot-restore', [
      'snapshot',
      'restore',
      'workflow',
      '--yes',
    ])
    await app.wait('Prisma reconnect after restore')
    assert.equal(await present(target, 'after-snapshot'), 0)
    await stop()
    record('db_warm', await restart())
    await app.wait('Prisma reconnect after restart')
    await assertApp(app, target.url)
    assert.equal((await app.status()).id, reloaded.id)

    await fixture.resetOwned(target, 'migrate')
    assert.equal((await app.wait('Prisma after migrate reset', value => value.count === 0)).count, 0)
    await fixture.seed('after-reset', target)
    await assertApp(app, target.url)
    await verifyForceReset(fixture, target, app, 'sidegres')
  }
  finally {
    await app.stop()
  }
}

export async function assertMetadata(target: Target, seeded: boolean) {
  const { rows } = await withDb(target.url, db => db.query(`
    SELECT "amount", "payload", "rev", encode("bytes", 'hex') AS bytes,
    ("seenAt" = "User"."createdAt") AS timestamp_matches
    FROM "VerificationMeta" JOIN "User" ON "VerificationMeta"."id" = "User"."id"
  `))
  assert.deepEqual(rows, seeded
    ? [
        {
          amount: '12.35',
          payload: { ready: true },
          rev: '9007199254740993',
          bytes: 'abcd',
          timestamp_matches: true,
        },
      ]
    : [])
}

export async function deployment(fixture: Fixture, target: Target, migration: string, seeded: boolean, record: (name: string, ms: number) => void) {
  const label = seeded ? 'deployment-seeded' : 'deployment-empty'
  if (seeded) {
    const parked = join(fixture.dir, 'parked-migration')
    await rename(migration, parked)
    try {
      await deploy(fixture, target, 'deployment-initial')
      await fixture.seed('deployment-existing', target)
    }
    finally {
      await rename(parked, migration)
    }
  }
  record('migrate_deploy', await deploy(fixture, target, label))
  await fixture.prisma(`${label}-status`, ['migrate', 'status'], target)
  await assertMetadata(target, seeded)
  if (!seeded) {
    await fixture.seed(label, target)
  }
  async function history() {
    return withDb(target.url, async db => (await db.query<{ migration_name: string, checksum: string }>('SELECT migration_name, checksum FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name')).rows)
  }
  const before = await history()
  const expected = (await readdir(fixture.migrations, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  assert.deepEqual(before.map(row => row.migration_name), expected)
  const next = await fixture.prisma(`${label}-deploy-repeat`, ['migrate', 'deploy'], target)
  assert.match(next, /No pending migrations/)
  assert.deepEqual(await history(), before)
  const app = await fixture.app(label, target, 10, true)
  try {
    await assertApp(app, target.url, join(fixture.dir, '.output/public'))
    await assertPrismaMetadata(app, seeded)
    await app.write(label)
    assert.equal(await present(target, label), 1)
    if (seeded) {
      await verifyForceReset(fixture, target, app, 'docker')
    }
  }
  finally {
    await app.stop()
  }
}
