import type { Fixture } from './fixture.ts'
import type { Scope } from './process.ts'
import type { Target } from './targets.ts'
import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { join } from 'pathe'
import { until } from './process.ts'
import { withDb } from './targets.ts'

interface CrashSample {
  round: number
  recoveredMs: number
  acknowledged: number
  checkpointed: number
  lost: string[]
  unacknowledgedCommits: number
}

function checkpoint(target: Target) {
  return withDb(target.url, db => db.query('CHECKPOINT'))
}

async function transactions(target: Target) {
  const { rows } = await withDb(target.url, db => db.query<{ email: string, titles: string[] }>(`
    SELECT "email", ARRAY(SELECT "title" FROM "Post" WHERE "authorId" = "User"."id" ORDER BY "title") AS titles
    FROM "User" WHERE email LIKE 'crash-%@verify.invalid'
  `))
  const tokens = new Set<string>()
  for (const { email, titles } of rows) {
    const token = email.replace(/@verify\.invalid$/, '')
    assert.deepEqual(titles, [`${token}:0`, `${token}:1`], `partial transaction ${token}`)
    assert.ok(!tokens.has(token), `duplicate transaction ${token}`)
    tokens.add(token)
  }
  const check = await withDb(target.url, db => db.query(`
    SELECT p.id FROM "Post" p
    LEFT JOIN "User" u ON u.id = p."authorId"
    WHERE u.id IS NULL
  `))
  assert.equal(check.rowCount, 0, 'orphan post after crash')
  return tokens
}

export async function crash(scope: Scope, fixture: Fixture, target: Target, label: string, rounds: number, seed: number, logDir: string) {
  const { stop, restart } = target
  assert.ok(stop && restart, 'crash testing requires an owned server')
  const app = await fixture.app(`${label}-nuxt`, target, 10)
  const ledger = join(logDir, `${label}-ledger.jsonl`)
  const acknowledged = new Set<string>()
  const submitted = new Set<string>()
  const output: CrashSample[] = []
  function writeEvent(event: object) {
    appendFileSync(ledger, `${JSON.stringify(event)}\n`, { mode: 0o600 })
  }
  async function send(token: string) {
    submitted.add(token)
    await app.write(token)
    acknowledged.add(token)
    writeEvent({
      event: 'acknowledged',
      token,
      at: Date.now(),
    })
  }
  try {
    for (let round = 1; round <= rounds; round++) {
      scope.signal.throwIfAborted()
      await target.inspect()
      await send(`crash-${round}-before`)
      await checkpoint(target)
      const protectedTokens = await transactions(target)
      writeEvent({
        event: 'checkpoint',
        round,
        tokens: [...protectedTokens],
      })

      let next = 0
      const kill = new AbortController()
      let inFlight = 0
      const errors: unknown[] = []
      const limit = 6 + ((Math.imul(round, 17) ^ seed) >>> 0) % 20
      const latest = new Set<string>()
      const workers = Promise.all(Array.from({ length: 4 }, async () => {
        while (!kill.signal.aborted && errors.length === 0) {
          const token = `crash-${round}-load-${next++}`
          inFlight++
          try {
            await send(token)
            latest.add(token)
          }
          catch (error) {
            if (!kill.signal.aborted) {
              errors.push(error)
            }
          }
          finally {
            inFlight--
          }
        }
      }))
      try {
        await until(scope, 'writes in flight before crash', 15_000, async () => {
          if (errors.length > 0) {
            throw errors[0]
          }
          return latest.size >= limit && inFlight > 0
            ? true
            : undefined
        }, target.check)
        await target.inspect()
        kill.abort()
        writeEvent({
          event: 'kill',
          round,
          inFlight,
          at: Date.now(),
        })
        await stop(true)
      }
      finally {
        kill.abort()
        await workers
      }
      const started = performance.now()
      await restart()
      await app.wait('Nuxt/Prisma recovery')
      const recoveredMs = performance.now() - started
      const recovered = await transactions(target)
      for (const token of recovered) {
        assert.ok(submitted.has(token), `unexpected committed transaction ${token}`)
      }
      for (const token of protectedTokens) {
        assert.ok(recovered.has(token), `lost checkpointed commit ${token}`)
      }
      const lost = [...acknowledged].filter(token => !recovered.has(token))
      if (target.spec.sync) {
        assert.deepEqual(lost, [], 'synchronous acknowledged commits disappeared')
      }
      const unacknowledgedCommits = [...recovered].filter(token => !acknowledged.has(token)).length
      const sample = {
        round,
        recoveredMs,
        acknowledged: acknowledged.size,
        checkpointed: protectedTokens.size,
        lost,
        unacknowledgedCommits,
      }
      output.push(sample)
      writeEvent({ event: 'recovered', ...sample })
      for (const token of lost) {
        acknowledged.delete(token)
      }
      await send(`crash-${round}-after`)
    }
    await checkpoint(target)
    await transactions(target)
    await withDb(target.url, async (db) => {
      await db.query('VACUUM "User", "Post"')
      await db.query('REINDEX TABLE "Post"')
    })
    return output
  }
  finally {
    await app.stop()
  }
}
