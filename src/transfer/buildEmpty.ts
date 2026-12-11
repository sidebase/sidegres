import type { BuiltDatabase } from './archive/index.ts'
import type { TransferServiceOptions } from './TransferService.ts'
import { createPGlite } from '../database/index.ts'
import { MEMORY_DATA_DIR } from '../defaults.ts'
import { SidegresError } from '../errors.ts'
import { readPgMajor } from '../home/index.ts'
import { buildStagedDatabase, prepareReplacementPolicy, withTempInstance } from './tempInstance.ts'

/** A fresh empty database for `reset`, staged on disk or open in memory. */
export async function buildEmpty(dataDir: string, options: TransferServiceOptions): Promise<BuiltDatabase> {
  const { extensions, synchronousCommit } = options
  const empty = { sizeBytes: 0, tableCount: 0, rowCount: 0 }
  if (dataDir === MEMORY_DATA_DIR) {
    return { kind: 'memory', instance: await createPGlite({ extensions, synchronousCommit }), ...empty }
  }
  return buildStagedDatabase(dataDir, async (path) => {
    await withTempInstance({ dataDir: path, extensions, synchronousCommit }, instance => prepareReplacementPolicy(instance, options.autoCreateExtension))
    if (await readPgMajor(path) === null) {
      throw new SidegresError('IMPORT_FAILED', `Initialising an empty database in ${path} failed (no PG_VERSION)`)
    }
    return { kind: 'directory', path, ...empty }
  })
}
