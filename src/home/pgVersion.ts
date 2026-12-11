import { readFile } from 'node:fs/promises'
import { join } from 'pathe'
import { SidegresError } from '../errors.ts'
import { errorCode } from './process.ts'

/** Major from `PG_VERSION`, `null` for a new (missing or empty) directory. */
export async function readPgMajor(dataDir: string) {
  try {
    const major = (await readFile(join(dataDir, 'PG_VERSION'), 'utf8')).trim()
    return major === ''
      ? null
      : major
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return null
    }
    throw error
  }
}

/** Throws `PG_MAJOR_MISMATCH` if the data directory was created with another Postgres major. */
export async function checkPgMajor(dataDir: string, expectedMajor: string) {
  const major = await readPgMajor(dataDir)
  if (major !== null && major !== expectedMajor) {
    throw new SidegresError(
      'PG_MAJOR_MISMATCH',
      `${dataDir} was created with Postgres ${major}, but this version runs Postgres ${expectedMajor}. Run \`sidegres upgrade\` to convert it.`,
      {
        details: { dataDir, found: major, expected: expectedMajor },
      },
    )
  }
  return major
}
