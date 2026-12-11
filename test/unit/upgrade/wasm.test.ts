import type { InstallOldContext } from '../../../src/upgrade/index.ts'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PG_MAJOR } from '../../../src/database/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { resolveUpgradeSource, runUpgrade } from '../../../src/upgrade/index.ts'
import { wasmMethod } from '../../../src/upgrade/methods/wasm.ts'

const ROOT = fileURLToPath(new URL('../../.tmp/upgrade-wasm', import.meta.url))

let caseDir: string

/** Stand-ins for the old packages: imports resolve, opening a directory fails. */
async function installFakeOld(context: InstallOldContext) {
  const modules = join(context.installDir, 'node_modules', '@electric-sql')
  await mkdir(join(modules, 'pglite'), { recursive: true })
  await mkdir(join(modules, 'pglite-tools'), { recursive: true })
  await writeFile(join(context.installDir, 'package.json'), JSON.stringify({ name: 'sidegres-upgrade', private: true, type: 'module' }))
  await writeFile(join(modules, 'pglite', 'package.json'), JSON.stringify({ name: '@electric-sql/pglite', type: 'module', exports: './index.js' }))
  await writeFile(join(modules, 'pglite', 'index.js'), 'export class PGlite { static async create() { throw new Error(\'fake PGlite cannot open\') } }\n')
  await writeFile(join(modules, 'pglite-tools', 'package.json'), JSON.stringify({
    name: '@electric-sql/pglite-tools',
    type: 'module',
    exports: { './pg_dump': './pg_dump.js' },
  }))
  await writeFile(join(modules, 'pglite-tools', 'pg_dump.js'), 'export async function pgDump() { throw new Error(\'unreachable\') }\n')
}

/** Old packages whose pg_dump sends one 9297-byte query in libpq's 8192-byte pieces; the dump lists what PGlite received. */
async function installSplittingOld(context: InstallOldContext) {
  await installFakeOld(context)
  const modules = join(context.installDir, 'node_modules', '@electric-sql')
  await writeFile(join(modules, 'pglite', 'index.js'), `export class PGlite {
  received = []
  static async create() { return new PGlite() }
  async query() { return { rows: [] } }
  execProtocolRawSync(bytes) {
    this.received.push(bytes.length)
    return new Uint8Array(0)
  }
  async close() {}
}
`)
  await writeFile(join(modules, 'pglite-tools', 'pg_dump.js'), `import { Buffer } from 'node:buffer'
function int32(value) {
  const bytes = Buffer.alloc(4)
  bytes.writeInt32BE(value)
  return bytes
}
export async function pgDump({ pg }) {
  const params = Buffer.from('user\\0postgres\\0\\0')
  pg.execProtocolRawSync(Buffer.concat([int32(8 + params.length), int32(196608), params]))
  const sql = Buffer.from("SELECT '" + 'x'.repeat(9282) + "'\\0")
  const query = Buffer.concat([Buffer.from('Q'), int32(4 + sql.length), sql])
  pg.execProtocolRawSync(query.subarray(0, 8192))
  pg.execProtocolRawSync(query.subarray(8192))
  return new File([JSON.stringify(pg.received)], 'dump.sql')
}
`)
}

beforeEach(async (context) => {
  caseDir = join(ROOT, `${process.pid}-${context.task.id}`)
  await rm(caseDir, { recursive: true, force: true })
  await mkdir(caseDir, { recursive: true })
})

afterEach(async () => {
  await rm(caseDir, { recursive: true, force: true })
})

describe('wasm dump child', () => {
  it('fails on a data directory without PG_VERSION', async () => {
    const installDir = join(caseDir, 'install')
    const dataDir = join(caseDir, 'source')
    await mkdir(dataDir, { recursive: true })
    await installFakeOld({
      installDir,
      packages: [],
      logger: silentLogger,
      signal: new AbortController().signal,
    })
    await expect(wasmMethod.dump({
      source: resolveUpgradeSource('17'),
      installDir,
      dataDir,
      dumpFile: join(caseDir, 'dump.sql'),
      tempDir: caseDir,
      packageEntry: '/unused',
      logger: silentLogger,
      signal: new AbortController().signal,
    })).rejects.toMatchObject({
      code: 'UPGRADE_FAILED',
      message: expect.stringContaining('PG_VERSION'),
    })
    expect(await readdir(dataDir)).toEqual([])
  })

  it('frames the dump queries so a query over 8 KiB reaches PGlite whole', async () => {
    const installDir = join(caseDir, 'install')
    const dataDir = join(caseDir, 'source')
    const dumpFile = join(caseDir, 'dump.sql')
    await mkdir(dataDir, { recursive: true })
    await writeFile(join(dataDir, 'PG_VERSION'), '17\n')
    await installSplittingOld({
      installDir,
      packages: [],
      logger: silentLogger,
      signal: new AbortController().signal,
    })
    await expect(wasmMethod.dump({
      source: resolveUpgradeSource('17'),
      installDir,
      dataDir,
      dumpFile,
      tempDir: caseDir,
      packageEntry: '/unused',
      logger: silentLogger,
      signal: new AbortController().signal,
    })).resolves.toMatchObject({ tableCount: 0, rowCount: 0 })
    expect(JSON.parse(await readFile(dumpFile, 'utf8'))).toEqual([23, 9297])
    expect(await readdir(installDir)).toContain('messageFramer.mjs')
  })

  it('turns a failing child into UPGRADE_FAILED and leaves the original untouched', async () => {
    const homeDir = join(caseDir, '.sidegres')
    const dataDir = join(caseDir, 'data')
    await mkdir(dataDir, { recursive: true })
    await writeFile(join(dataDir, 'PG_VERSION'), '17\n')
    await writeFile(join(dataDir, 'marker'), 'original')
    await expect(runUpgrade({ homeDir, dataDir, pgMajor: PG_MAJOR }, { installOld: installFakeOld }))
      .rejects
      .toMatchObject({
        code: 'UPGRADE_FAILED',
        message: expect.stringMatching(/nothing was changed[\s\S]*fake PGlite cannot open/),
      })
    expect((await readdir(caseDir)).sort()).toEqual(['.sidegres', 'data'])
    expect((await readdir(dataDir)).sort()).toEqual(['PG_VERSION', 'marker'])
    expect(await readFile(join(dataDir, 'marker'), 'utf8')).toBe('original')
    expect(await readdir(homeDir)).toEqual([])
  })
})
