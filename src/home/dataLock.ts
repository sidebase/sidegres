import type { ProcessDeps } from './process.ts'
import type { HomeLock } from './serverInfo.ts'
import { randomUUID } from 'node:crypto'
import { isAbsolute, relative } from 'pathe'
import { SidegresError } from '../errors.ts'
import { canonicalPath, isDatabaseWorkspace } from './paths.ts'
import { acquireFileLock } from './serverInfo.ts'

export interface DataDirLock {
  readonly dataDir: string
  release: () => Promise<void>
}

export async function acquireDataDir(path: string, home: HomeLock, deps: ProcessDeps = {}): Promise<DataDirLock> {
  const [dataDir, canonicalHome] = await Promise.all([
    canonicalPath(path),
    canonicalPath(home.homeDir),
  ])
  if (isDatabaseWorkspace(dataDir) || isDatabaseWorkspace(canonicalHome)) {
    throw new SidegresError('USAGE', 'The database and Sidegres home must be outside swap and upgrade workspaces', {
      details: { homeDir: home.homeDir, dataDir },
    })
  }
  const relativeHome = relative(dataDir, canonicalHome)
  if (relativeHome !== '..' && !relativeHome.startsWith('../') && !isAbsolute(relativeHome)) {
    throw new SidegresError('USAGE', `The Sidegres home must be outside the data directory ${dataDir}`, {
      details: { homeDir: home.homeDir, dataDir },
    })
  }
  // Sibling of the data directory, so replacing the database keeps ownership intact.
  const file = `${dataDir}.sidegres.lock`
  const content = `${JSON.stringify({
    ...home.info,
    homeDir: home.homeDir,
    id: randomUUID(),
  })}\n`
  const release = await acquireFileLock({ file, homeDir: home.homeDir, dataDir }, content, deps)
  return { dataDir, release }
}
