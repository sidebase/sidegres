import type { SwapStep } from '../../src/transfer/index.ts'
import process from 'node:process'
import { createPGlite, Database } from '../../src/database/index.ts'
import { silentLogger } from '../../src/logger.ts'
import { TransferService } from '../../src/transfer/index.ts'

/** Swaps `archive` into `dataDir` offline and kills the process at the requested boundary. */
async function main(dataDir: string, archive: string, exitAt: string) {
  const instance = await createPGlite({ dataDir })
  const database = new Database(instance, {
    options: { borrowAfterMs: 0, backgroundTasks: false },
    logger: silentLogger,
  })
  const transfer = new TransferService({
    database,
    home: { homeDir: `${dataDir}.sidegres`, dataDir },
    logger: silentLogger,
    options: { extensions: [], synchronousCommit: false },
  })
  await transfer.run('import', {}, context => transfer.replaceFromArchive(context, archive, {
    failureCode: 'IMPORT_FAILED',
    onStep: (step: SwapStep) => {
      if (step === exitAt) {
        process.kill(process.pid, 'SIGKILL')
      }
    },
  }))
  process.exit(0)
}

const [dataDir, archive, exitAt] = process.argv.slice(2)
if (dataDir === undefined || archive === undefined || exitAt === undefined) {
  process.stderr.write('usage: swapChild.ts <dataDir> <archive> <step>\n')
  process.exit(2)
}
main(dataDir, archive, exitAt).catch((error: unknown) => {
  process.stderr.write(`${String(error)}\n`)
  process.exit(1)
})
