import type { SeedState } from '../../src/seed/define.ts'
import type { SeedFileNames } from '../../src/seed/state.ts'
import { stageSeedFiles } from '../../src/seed/state.ts'

/** Stages and commits seed files in one go; production stages before the swap and commits after it. */
export async function copySeedFiles(homeDir: string, resolvedDir: string, files: SeedFileNames): Promise<SeedState['files']> {
  const staged = await stageSeedFiles(homeDir, resolvedDir, files)
  try {
    return await staged.commit()
  }
  catch (error) {
    await staged.discard().catch(() => {})
    throw error
  }
}
