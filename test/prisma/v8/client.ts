import process from 'node:process'
import { db } from './src/prisma/db.ts'

/** Client steps through `db.orm.public.<Model>`; run by `run.ts` in the work copy. Prints `name ok|fail ms detail`. */

class StepFailure extends Error {}

function check(condition: boolean, message: string) {
  if (!condition) {
    throw new StepFailure(message)
  }
}

function describe(error: unknown) {
  const text = error instanceof Error
    ? error.message
    : String(error)
  return text.trim().split('\n').slice(-6).join(' | ')
}

async function step(name: string, fn: () => Promise<void>) {
  const start = performance.now()
  try {
    await fn()
    process.stdout.write(`${name} ok ${Math.round(performance.now() - start)}\n`)
    return true
  }
  catch (error) {
    process.stdout.write(`${name} fail ${Math.round(performance.now() - start)} ${describe(error)}\n`)
    return false
  }
}

async function main() {
  const email = `v8-${Date.now()}@example.test`
  let userId = 0
  let postId = 0
  const results = [
    await step('client_create', async () => {
      const user = await db.orm.public.User.create({ email, name: 'Ada' })
      const post = await db.orm.public.Post.create({ title: 'First post', authorId: user.id })
      check(post.authorId === user.id, `post.authorId ${post.authorId} !== user.id ${user.id}`)
      // Column added by the scenario's migration; not in the committed contract.
      check('views' in post && post.views === 0, 'migrated column views missing or not 0')
      userId = user.id
      postId = post.id
    }),
    await step('client_where_first', async () => {
      const user = await db.orm.public.User.where({ email }).first()
      check(user?.id === userId, `expected user ${userId}, got ${user?.id}`)
      const missing = await db.orm.public.User.where({ email: `missing-${email}` }).first()
      check(missing === null, 'expected null for an unknown email')
    }),
    await step('client_parallel_50_reads', async () => {
      const rows = await Promise.all(Array.from({ length: 50 }, () => db.orm.public.Post.where({ authorId: userId }).first()))
      const hits = rows.filter(row => row?.id === postId).length
      check(hits === 50, `expected 50 hits, got ${hits}`)
    }),
  ]
  await db.close()
  if (results.includes(false)) {
    process.exitCode = 1
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`client: ${describe(error)}\n`)
  process.exitCode = 1
})
