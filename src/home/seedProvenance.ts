import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { seedStateFile } from './paths.ts'
import { errorCode } from './process.ts'
import { writeFileAtomic } from './serverInfo.ts'

const storedState = z.looseObject({
  schemaVersion: z.literal(1),
  live: z.boolean().optional(),
})

/**
 * After a replacement outside the seed (import, snapshot restore, reset): the seed state stays for `seed reset`, but no
 * longer describes the live data (`live: false`). The seed writes `live: true` again after its own replacements.
 */
export async function detachSeedState(homeDir: string): Promise<void> {
  const file = seedStateFile(homeDir)
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return
    throw error
  }
  let json: unknown
  try {
    json = JSON.parse(raw)
  }
  catch {
    return
  }
  const state = storedState.safeParse(json)
  if (!state.success || state.data.live === false)
    return
  await writeFileAtomic(file, `${JSON.stringify({ ...state.data, live: false }, null, 2)}\n`)
}
