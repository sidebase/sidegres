import process from 'node:process'
import { createPGlite, Database } from '../../../../src/database/index.ts'
import { silentLogger } from '../../../../src/logger.ts'

async function main() {
  const database = new Database(await createPGlite(), {
    options: { borrowAfterMs: 1000, backgroundTasks: true },
    logger: silentLogger,
  })
  await database.query('CREATE TABLE t (id int)')
  await database.close()
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
