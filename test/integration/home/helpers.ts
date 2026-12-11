import type { ServerInfo } from '../../../src/home/index.ts'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'

const REPO_TMP_ROOT = fileURLToPath(new URL('../../.tmp/home', import.meta.url))
/** The deepest socket a test puts in there: `<root>/<file>/<prefix>-XXXXXX/private/s.sock`. */
const SOCKET_SUFFIX_BYTES = '/control/mk-XXXXXX/private/s.sock'.length
/** Inside the repo, unless its path is so long that sockets would exceed the path limit: then the short TMPDIR vitest.config.ts picked. */
const TMP_ROOT = Buffer.byteLength(REPO_TMP_ROOT) + SOCKET_SUFFIX_BYTES <= 103
  ? REPO_TMP_ROOT
  : join(process.env.TMPDIR ?? tmpdir(), 'home')

/** Temp directories of one test file. `mkdtemp` names are unique, so `cleanup` removes only this run's directories (concurrent runs share the root). */
export function tempDirs(name: string) {
  const root = join(TMP_ROOT, name)
  const created: string[] = []
  return {
    async create(prefix: string) {
      const make = async () => {
        await mkdir(root, { recursive: true })
        return mkdtemp(join(root, `${prefix}-`))
      }
      // Another run's cleanup may remove the empty root in between.
      const dir = await make().catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
          return make()
        }
        throw error
      })
      created.push(dir)
      return dir
    },
    async cleanup() {
      await Promise.all(created.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
      // Fails while another run still uses the root.
      await rmdir(root).catch(() => {})
    },
  }
}

export function serverInfo(patch: Partial<ServerInfo> = {}): ServerInfo {
  return {
    pid: process.pid,
    mode: 'server',
    port: null,
    hosts: [],
    controlSocket: null,
    startedAt: new Date().toISOString(),
    toolVersion: '0.0.0',
    pgMajor: '18',
    ...patch,
  }
}

/** Pid of a process that has already exited. */
export async function deadPid() {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  const pid = child.pid
  await new Promise(resolve => child.once('exit', resolve))
  if (pid === undefined) {
    throw new Error('no pid')
  }
  return pid
}
