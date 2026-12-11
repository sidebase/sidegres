import process from 'node:process'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '@prisma/client'
import pg from 'pg'
import { readScenarioEnv, runScenarioAndExit } from '../scenario.ts'

const mode = process.argv[2]
if (mode !== 'engine' && mode !== 'adapter') {
  throw new Error('Usage: node run.ts engine|adapter')
}

function withPgbouncer(url: string) {
  const parsed = new URL(url)
  parsed.searchParams.set('pgbouncer', 'true')
  return parsed.toString()
}

function createClient(url: string) {
  return mode === 'engine'
    ? new PrismaClient({
        datasourceUrl: withPgbouncer(url),
      })
    : new PrismaClient({
        adapter: new PrismaPg({ connectionString: url }),
      })
}

const env = readScenarioEnv()
const borrowPrisma = createClient(env.borrowDatabaseUrl)
const withLookup = borrowPrisma.$extends({
  query: {
    tag: {
      async create({ args, query }) {
        const count = await borrowPrisma.tag.count({
          where: {
            label: { startsWith: 'borrow-owner' },
          },
        })
        return query({
          ...args,
          data: { ...args.data, label: `${args.data.label}-${count}` },
        })
      },
    },
  },
})

void runScenarioAndExit({
  label: `prisma 6 ${mode}`,
  cwd: import.meta.dirname,
  env,
  prisma: createClient(env.databaseUrl),
  borrowPrisma: withLookup,
  createPool: connectionString => new pg.Pool({ connectionString, max: 4 }),
  skipGenerateFlag: true,
  expectations: { borrow: 'ok', borrowLogLines: 1 },
})
