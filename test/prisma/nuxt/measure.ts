import assert from 'node:assert/strict'
import process from 'node:process'
import { PrismaPg } from '@prisma/adapter-pg'
import { z } from 'zod'
import { PrismaClient } from './generated/client.ts'

const schema = process.env.NUXT_DATABASE_SCHEMA ?? 'public'
const workers = z.coerce.number().int().positive().parse(process.env.VERIFY_POOL)
const loops = z.coerce.number().int().positive().parse(process.env.VERIFY_ROUNDS)
const prisma = new PrismaClient({
  adapter: new PrismaPg({
    connectionString: z.string().min(1).parse(process.env.DATABASE_URL),
    max: workers,
    connectionTimeoutMillis: 5_000,
  }, { schema }),
})

async function measure(run: (id: string) => Promise<void>) {
  const samples: number[] = []
  const start = performance.now()
  await Promise.all(Array.from({ length: workers }, async (_, worker) => {
    for (let index = 0; index < loops; index++) {
      const before = performance.now()
      await run(`${worker}-${index}`)
      samples.push(performance.now() - before)
    }
  }))
  return { samples, ms: performance.now() - start }
}

async function main() {
  try {
    await prisma.user.count()
    const read = await measure(async () => {
      const posts = await prisma.post.findMany({
        where: { published: true },
        orderBy: { id: 'asc' },
        include: { author: true, tags: true },
        take: 10,
      })
      assert.equal(posts.length, 2)
    })
    const transaction = await measure(async (id) => {
      const email = `measure-${id}@verify.invalid`
      await prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: { email },
        })
        await tx.post.createMany({
          data: [0, 1].map(index => ({ authorId: user.id, title: `${id}:${index}` })),
        })
      })
    })
    process.stdout.write(`VERIFY_MEASURE ${JSON.stringify({ prisma_read: read, prisma_transaction: transaction })}\n`)
  }
  finally {
    await prisma.$disconnect()
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error
    ? error.message
    : String(error)}\n`)
  process.exitCode = 1
})
