import { homedir } from 'node:os'
import process from 'node:process'
import { join, resolve } from 'pathe'

type Env = Record<string, string | undefined>

function nonEmpty(value: string | undefined) {
  return value !== undefined && value !== ''
    ? value
    : undefined
}

/**
 * Per-user seed cache root: `SIDEGRES_SEED_CACHE_DIR`, else `$XDG_CACHE_HOME/sidegres/seeds`, else the platform cache
 * directory (`~/.cache`, macOS `~/Library/Caches`, Windows `%LOCALAPPDATA%`). The override is made absolute and normalized.
 */
export function seedCacheDir(env: Env = process.env, platform: NodeJS.Platform = process.platform, home: string = homedir()) {
  const override = nonEmpty(env.SIDEGRES_SEED_CACHE_DIR)
  if (override !== undefined)
    return resolve(override)
  const xdg = nonEmpty(env.XDG_CACHE_HOME)
  if (xdg !== undefined)
    return join(xdg, 'sidegres', 'seeds')
  if (platform === 'darwin')
    return join(home, 'Library', 'Caches', 'sidegres', 'seeds')
  if (platform === 'win32')
    return join(nonEmpty(env.LOCALAPPDATA) ?? join(home, 'AppData', 'Local'), 'sidegres', 'seeds')
  return join(home, '.cache', 'sidegres', 'seeds')
}
