import { createHash } from 'node:crypto'
import { writeSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import process from 'node:process'
import { PG_MAJOR } from '../../src/database/index.ts'
import { silentLogger } from '../../src/logger.ts'
import { runUpgrade } from '../../src/upgrade/index.ts'

const [homeDir, dataDir, killAt, date] = process.argv.slice(2)
if (homeDir === undefined || dataDir === undefined || killAt === undefined || date === undefined) {
  throw new Error('Expected home, data directory, interruption point, and backup date')
}

async function main(homeDir: string, dataDir: string, killAt: string, date: string) {
  function interrupt(step: string) {
    if (step === killAt) {
      writeSync(1, `${step}\n`)
      process.kill(process.pid, 'SIGKILL')
    }
  }

  await runUpgrade({ homeDir, dataDir, pgMajor: PG_MAJOR }, {
    now: () => new Date(date),
    installOld: async () => {},
    dumpOld: async ({ dumpFile }) => {
      await writeFile(dumpFile, `
CREATE TABLE marker (value text NOT NULL);
SET no_such_setting_in_this_major = on;
INSERT INTO marker VALUES ('upgraded');
`)
      return {
        tableCount: 1,
        rowCount: 1,
        tableDigest: createHash('sha256').update('["public","marker","1"]\n').digest('hex'),
      }
    },
    logger: {
      ...silentLogger,
      warn: () => interrupt('restoring'),
    },
    onStep: interrupt,
  })
}

main(homeDir, dataDir, killAt, date).catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
