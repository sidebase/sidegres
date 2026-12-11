import type { UpgradeMethod } from '../types.ts'
import { SidegresError } from '../../errors.ts'
import { runNodeChild, stageChild } from '../child.ts'
import { messageFramerScript } from '../paths.ts'
import { dumpOldResultSchema } from '../types.ts'

const CHILD = 'dumpWithWasm.mjs'

function parseCounts(stdout: string) {
  const last = stdout.trim().split('\n').at(-1) ?? ''
  try {
    return dumpOldResultSchema.parse(JSON.parse(last))
  }
  catch (error) {
    throw new SidegresError('UPGRADE_FAILED', 'The old dump process returned an invalid table inventory.', { cause: error })
  }
}

/** Postgres 17 sources: old PGlite + its `pglite-tools` dump in a child (`children/dumpWithWasm.mjs`). */
export const wasmMethod: UpgradeMethod = {
  packages: source => [
    `@electric-sql/pglite@${source.pglite}`,
    ...(source.tools === null
      ? []
      : [`@electric-sql/pglite-tools@${source.tools}`]),
  ],
  dump: async (context) => {
    const { installDir, dataDir, dumpFile, logger, signal } = context
    await stageChild('tableInventory.mjs', installDir)
    await stageChild('messageFramer.mjs', installDir, messageFramerScript())
    const script = await stageChild(CHILD, installDir)
    logger.debug(`Dumping ${dataDir} with PGlite ${context.source.pglite} and pglite-tools ${context.source.tools}`)
    const { stdout } = await runNodeChild(script, [dataDir, dumpFile], { cwd: installDir, signal, logger })
    return parseCounts(stdout)
  },
}
