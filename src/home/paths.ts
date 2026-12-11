import { createHash } from 'node:crypto'
import { readlink, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { basename, dirname, join, normalize, resolve } from 'pathe'
import { errorCode } from './process.ts'

async function resolvePath(path: string, links: number): Promise<string> {
  try {
    return normalize(await realpath(path))
  }
  catch (error) {
    if (errorCode(error) !== 'ENOENT' || dirname(path) === path || links === 40) {
      throw error
    }
  }
  // A swap can leave a symlink pointing to a temporarily missing directory.
  const parent = await resolvePath(dirname(path), links)
  const candidate = join(parent, basename(path))
  let target: string
  try {
    target = await readlink(candidate)
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'EINVAL') {
      return candidate
    }
    throw error
  }
  return resolvePath(resolve(parent, target), links + 1)
}

export function canonicalPath(path: string): Promise<string> {
  return resolvePath(resolve(path), 0)
}

export interface HomePaths {
  home: string
  serverInfo: string
  snapshots: string
  capture: string
}

export function homePaths(homeDir: string): HomePaths {
  return {
    home: homeDir,
    serverInfo: join(homeDir, 'server.json'),
    snapshots: join(homeDir, 'snapshots'),
    capture: join(homeDir, 'capture.json'),
  }
}

/** `<home>/seed/`: seed state and small copies of the refresh/verify files. */
export function seedDir(homeDir: string): string {
  return join(homeDir, 'seed')
}

export function seedStateFile(homeDir: string): string {
  return join(seedDir(homeDir), 'state.json')
}

export function seedFilesDir(homeDir: string): string {
  return join(seedDir(homeDir), 'files')
}

export interface SwapPaths {
  data: string
  work: string
  marker: string
  next: string
  previous: string
}

const SWAP_WORK_SUFFIX = '.swap-work'
const UPGRADE_WORK_SUFFIX = '.upgrade-work'

export function isDatabaseWorkspace(path: string) {
  return path.toLowerCase().split('/').some(part => part.endsWith(SWAP_WORK_SUFFIX) || part.endsWith(UPGRADE_WORK_SUFFIX))
}

/** A private sibling workspace keeps both renames on the same filesystem. */
export function swapPaths(dataDir: string): SwapPaths {
  const work = `${dataDir}${SWAP_WORK_SUFFIX}`
  return {
    data: dataDir,
    work,
    marker: join(work, 'sidegres-swap.json'),
    next: join(work, 'next'),
    previous: join(work, 'previous'),
  }
}

export function upgradePaths(dataDir: string) {
  const work = `${dataDir}${UPGRADE_WORK_SUFFIX}`
  return {
    work,
    install: join(work, 'install'),
    source: join(work, 'source'),
    dump: join(work, 'dump.sql'),
    staged: join(work, 'staged'),
    marker: join(work, 'sidegres-upgrade.json'),
  }
}

export function upgradeBackupPath(dataDir: string, major: string, date: Date) {
  const stamp = date.toISOString().replace(/[:.]/g, '-')
  return join(dirname(dataDir), `${basename(dataDir)}-pg${major}-backup-${stamp}`)
}

export function upgradeBackupDataPath(dataDir: string, major: string, date: Date) {
  return join(upgradeBackupPath(dataDir, major, date), 'data')
}

export interface PlatformDeps {
  platform?: NodeJS.Platform
  tmpDir?: string
}

/** Unix socket inside the private `<tmpdir>/sidegres/` (checked like the registry); a named pipe on Windows. */
export function controlSocketPath(homeDir: string, deps: PlatformDeps = {}) {
  const hash = createHash('sha256').update(homeDir).digest('hex').slice(0, 12)
  return (deps.platform ?? process.platform) === 'win32'
    ? `\\\\.\\pipe\\sidegres-${hash}`
    : join(registryDir(deps.tmpDir), `${hash}.sock`)
}

/** Per-user directory of in-memory servers, addressed by port. */
export function registryDir(tmpDir = tmpdir()) {
  return join(tmpDir, 'sidegres')
}

export function registryPath(port: number, tmpDir?: string) {
  return join(registryDir(tmpDir), `${port}.json`)
}
