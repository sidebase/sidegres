import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, relative } from 'pathe'
import { z } from 'zod'
import { SidegresError } from './errors.ts'

export const PACKAGE_NAME = '@sidebase/sidegres'

const packageJson = z.object({
  name: z.string(),
})

function isPackageRoot(dir: string) {
  const file = join(dir, 'package.json')
  if (!existsSync(file)) {
    return false
  }
  try {
    const parsed = packageJson.safeParse(JSON.parse(readFileSync(file, 'utf8')))
    return parsed.success && parsed.data.name === PACKAGE_NAME
  }
  catch {
    return false
  }
}

/** Root of this package and whether the running code is `src/` (development) or the built `dist/`. */
export function packageLayout(moduleUrl: string = import.meta.url) {
  const file = fileURLToPath(moduleUrl)
  let dir = dirname(file)
  while (!isPackageRoot(dir)) {
    const parent = dirname(dir)
    if (parent === dir) {
      throw new SidegresError('INTERNAL_ERROR', `Could not find the sidegres package root above ${file}`)
    }
    dir = parent
  }
  const mode = relative(dir, file).startsWith('src/')
    ? 'src'
    : 'dist'
  return { root: dir, mode }
}
