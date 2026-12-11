import { PrismaPg } from '@prisma/adapter-pg'
import pg from 'pg'
import { readScenarioEnv, runScenarioAndExit } from '../scenario.ts'
import { PrismaClient } from './generated/client.ts'

function createClient(connectionString: string) {
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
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
  label: 'prisma 7 adapter',
  cwd: import.meta.dirname,
  env,
  prisma: createClient(env.databaseUrl),
  borrowPrisma: withLookup,
  createPool: connectionString => new pg.Pool({ connectionString, max: 4 }),
  skipGenerateFlag: false,
  expectations: { borrow: 'ok', borrowLogLines: 1 },
})
