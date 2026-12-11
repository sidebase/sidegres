import process from 'node:process'
import { PrismaPg } from '@prisma/adapter-pg'
import { z } from 'zod'
import { PrismaClient } from './generated/client.ts'

const client = new PrismaClient({
  adapter: new PrismaPg({
    connectionString: z.string().min(1).parse(process.env.DATABASE_URL),
  }, {
    schema: process.env.NUXT_DATABASE_SCHEMA ?? 'public',
  }),
})
async function main() {
  try {
    await client.user.upsert({
      where: { email: 'seed@verify.invalid' },
      update: {},
      create: {
        email: 'seed@verify.invalid',
        role: 'ADMIN',
        posts: {
          create: [
            {
              title: 'Sidegres seed A',
              published: true,
              tags: {
                create: { label: 'fixture' },
              },
            },
            { title: 'Sidegres seed B', body: 'second', published: true },
          ],
        },
      },
    })
  }
  finally {
    await client.$disconnect()
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error
    ? error.message
    : String(error)}\n`)
  process.exitCode = 1
})
