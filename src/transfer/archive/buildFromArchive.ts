import type { PGliteInstance } from '../../database/index.ts'
import type { OperationContext, TransferServiceOptions } from '../TransferService.ts'
import { openAsBlob } from 'node:fs'
import { createPGlite, PG_MAJOR } from '../../database/index.ts'
import { MEMORY_DATA_DIR } from '../../defaults.ts'
import { SidegresError } from '../../errors.ts'
import { checkPgMajor } from '../../home/index.ts'
import { countRows, countTables } from '../counts.ts'
import { assertReadable } from '../files.ts'
import { buildStagedDatabase, prepareReplacementPolicy, withTempInstance } from '../tempInstance.ts'
import { readArchiveInfo } from './readArchiveMajor.ts'

export interface BuildFromArchiveOptions {
  /** Absolute path of the `.tgz`. */
  file: string
  /** Live data directory, or `memory://`. */
  dataDir: string
  options: TransferServiceOptions
  context: OperationContext
  /** Expected Postgres major; default the bundled one. */
  pgMajor?: string
}

interface BuildCounts {
  sizeBytes: number
  tableCount: number
  rowCount: number
}

/** `directory`: verified and closed, ready to be renamed into place. `memory`: open; the caller installs or closes it. */
export type BuiltDatabase
  = | (BuildCounts & { kind: 'directory', path: string })
    | (BuildCounts & { kind: 'memory', instance: PGliteInstance })

function buildFailed(file: string, error: unknown) {
  if (error instanceof SidegresError) {
    return error
  }
  const reason = error instanceof Error
    ? error.message
    : String(error)
  return new SidegresError('IMPORT_FAILED', `${file} could not be loaded as a data directory archive: ${reason}`, {
    cause: error,
    details: { file },
  })
}

async function checkArchiveMajor(file: string, expected: string) {
  const { major, hasControlFile } = await readArchiveInfo(file, expected)
  if (major === null) {
    throw new SidegresError('IMPORT_FAILED', `${file} is not a data directory archive (no PG_VERSION inside)`, {
      details: { file },
    })
  }
  if (major !== expected) {
    throw new SidegresError(
      'PG_MAJOR_MISMATCH',
      `${file} holds a Postgres ${major} data directory, but this version runs Postgres ${expected}. Run \`sidegres upgrade\` on a directory made from it.`,
      {
        details: { file, found: major, expected },
      },
    )
  }
  if (!hasControlFile) {
    throw new SidegresError('IMPORT_FAILED', `${file} is not a complete data directory archive (no global/pg_control inside)`, {
      details: { file },
    })
  }
}

async function count(instance: PGliteInstance) {
  return {
    tableCount: await countTables(instance.pglite),
    rowCount: await countRows(instance.pglite),
  }
}

/**
 * Verifies an archive in a staged directory or an open in-memory instance. Checks the PG major before loading.
 */
export async function buildFromArchive(options: BuildFromArchiveOptions): Promise<BuiltDatabase> {
  const { file, dataDir, context } = options
  const { autoCreateExtension, extensions, synchronousCommit } = options.options
  const expected = options.pgMajor ?? PG_MAJOR
  try {
    const { size: sizeBytes } = await assertReadable(file)
    context.progress('check')
    await checkArchiveMajor(file, expected)
    context.checkAborted()
    const loadDataDir = await openAsBlob(file)
    context.progress('load')
    if (dataDir === MEMORY_DATA_DIR) {
      const instance = await createPGlite({ loadDataDir, extensions, synchronousCommit })
      try {
        context.progress('verify')
        const counts = await count(instance)
        context.checkAborted()
        return {
          kind: 'memory',
          instance,
          sizeBytes,
          ...counts,
        }
      }
      catch (error) {
        await instance.pglite.close()
        throw error
      }
    }
    return await buildStagedDatabase(dataDir, async (path) => {
      const counts = await withTempInstance({
        dataDir: path,
        loadDataDir,
        extensions,
        synchronousCommit,
      }, async (instance) => {
        context.progress('verify')
        const counts = await count(instance)
        context.checkAborted()
        await prepareReplacementPolicy(instance, autoCreateExtension)
        return counts
      })
      if (await checkPgMajor(path, expected) === null) {
        throw new SidegresError('IMPORT_FAILED', `${file} did not produce a data directory (no PG_VERSION after loading)`, {
          details: { file },
        })
      }
      context.checkAborted()
      return {
        kind: 'directory',
        path,
        sizeBytes,
        ...counts,
      }
    })
  }
  catch (error) {
    throw buildFailed(file, error)
  }
}
