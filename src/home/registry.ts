import type { PrivateDirDeps } from './privateDir.ts'
import type { ProcessDeps } from './process.ts'
import type { ServerInfo } from './serverInfo.ts'
import { registryDir, registryPath } from './paths.ts'
import { checkPrivateDir, ensurePrivateDir, isOwnRegularFile } from './privateDir.ts'
import { errorCode, isStaleRecord } from './process.ts'
import { readServerInfoFile, sameServerOwner, serverInfoSchema, unlinkIfExists, writeFileAtomic } from './serverInfo.ts'

export interface RegistryDeps extends ProcessDeps, PrivateDirDeps {
  tmpDir?: string
}

export interface PortRegistration {
  readonly file: string
  unregister: () => Promise<void>
}

/** Writes `<tmpdir>/sidegres/<port>.json` (mode 0600) so `--port` finds an in-memory server. */
export async function registerByPort(port: number, info: ServerInfo, deps: RegistryDeps = {}): Promise<PortRegistration> {
  const record = serverInfoSchema.parse(info)
  await ensurePrivateDir(registryDir(deps.tmpDir), deps)
  const file = registryPath(port, deps.tmpDir)
  await writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`, 0o600)
  let done = false
  return {
    file,
    async unregister() {
      if (done) {
        return
      }
      done = true
      const existing = await readServerInfoFile(file)
      if (!sameServerOwner(existing, record)) {
        return
      }
      await unlinkIfExists(file)
    },
  }
}

/**
 * Live registry entry for `port`, `null` if missing, stale or not a regular file of this user.
 * Stale entries are left in place: `registerByPort` overwrites them, and deleting here could race with it.
 */
export async function readRegisteredServer(port: number, deps: RegistryDeps = {}) {
  const dir = registryDir(deps.tmpDir)
  try {
    await checkPrivateDir(dir, deps)
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return null
    }
    throw error
  }
  const file = registryPath(port, deps.tmpDir)
  if (!await isOwnRegularFile(file, deps)) {
    return null
  }
  return readServerInfoFile(file)
}

export async function findByPort(port: number, deps: RegistryDeps = {}) {
  const info = await readRegisteredServer(port, deps)
  return info === null || isStaleRecord(info, deps)
    ? null
    : info
}
