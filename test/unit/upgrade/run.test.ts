import type { DumpOld, DumpOldContext, InstallOldContext, UpgradeMethod } from '../../../src/upgrade/index.ts'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'pathe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PG_MAJOR } from '../../../src/database/index.ts'
import { EngineDisposalError, SidegresError } from '../../../src/errors.ts'
import { acquireHome, recordUpgradeBackup, recoverSwap, upgradeBackupPath, upgradePaths } from '../../../src/home/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { openOffline } from '../../../src/offline.ts'
import { withTempInstance } from '../../../src/transfer/tempInstance.ts'
import { tableInventory } from '../../../src/upgrade/children/tableInventory.mjs'
import { backupPath, resolveUpgradeSource, runUpgrade, UPGRADE_VERSIONS } from '../../../src/upgrade/index.ts'

vi.mock(import('../../../src/transfer/tempInstance.ts'), { spy: true })

const ROOT = fileURLToPath(new URL('../../.tmp/upgrade', import.meta.url))
const NOW = new Date('2026-11-28T10:20:30.456Z')
const DUMP = `SET statement_timeout = 0;
SET no_such_setting_in_this_major = on;
SELECT pg_catalog.set_config('search_path', '', false);
SELECT pg_catalog.set_config('no_such_setting_either', 'x', false);
CREATE TABLE public.item (id integer PRIMARY KEY, name text NOT NULL);
INSERT INTO public.item VALUES (1, 'a'), (2, 'b'), (3, 'c');
CREATE TABLE public.tag (id integer PRIMARY KEY);
INSERT INTO public.tag VALUES (1);
`
const INVENTORY = {
  tableCount: 2,
  rowCount: 4,
  tableDigest: createHash('sha256').update('["public","item","3"]\n["public","tag","1"]\n').digest('hex'),
}

let caseDir: string
let homeDir: string
let dataDir: string
let installs: InstallOldContext[]
let dumps: DumpOldContext[]

function target() {
  return { homeDir, dataDir, pgMajor: PG_MAJOR }
}

async function installOld(context: InstallOldContext) {
  installs.push(context)
}

function dumpWriting(sql: string): DumpOld {
  return async (context) => {
    dumps.push(context)
    await writeFile(context.dumpFile, sql)
    return INVENTORY
  }
}

async function oldDataDir(major: string) {
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(dataDir, 'PG_VERSION'), `${major}\n`)
  await writeFile(join(dataDir, 'marker'), 'original')
}

async function siblings() {
  return (await readdir(caseDir)).sort()
}

beforeEach(async (context) => {
  caseDir = join(ROOT, `${process.pid}-${context.task.id}`)
  homeDir = join(caseDir, '.sidegres')
  dataDir = join(caseDir, 'data')
  installs = []
  dumps = []
  await rm(caseDir, { recursive: true, force: true })
  await mkdir(caseDir, { recursive: true })
})

afterEach(async () => {
  await rm(caseDir, { recursive: true, force: true })
})

describe('version table', () => {
  it('maps the supported majors to exact versions', () => {
    expect(UPGRADE_VERSIONS).toEqual({
      17: { pglite: '0.4.6', tools: '0.3.6' },
      16: { pglite: '0.2.13', tools: null },
    })
  })
})

describe('resolveUpgradeSource', () => {
  it('uses the WASM dump for Postgres 17', () => {
    expect(resolveUpgradeSource('17')).toEqual({
      major: '17',
      pglite: '0.4.6',
      tools: '0.3.6',
      method: 'wasm',
    })
  })

  it('uses the machine pg_dump for Postgres 16', () => {
    expect(resolveUpgradeSource('16')).toEqual({
      major: '16',
      pglite: '0.2.13',
      tools: null,
      method: 'server',
    })
  })

  it('refuses an unknown major without --from-pglite', () => {
    expect(() => resolveUpgradeSource('15')).toThrow(expect.objectContaining({ code: 'UPGRADE_UNSUPPORTED' }))
    expect(() => resolveUpgradeSource('constructor')).toThrow(expect.objectContaining({ code: 'UPGRADE_UNSUPPORTED' }))
  })

  it('takes --from-pglite for an unknown major and serves it', () => {
    expect(resolveUpgradeSource('15', '0.1.5')).toEqual({
      major: '15',
      pglite: '0.1.5',
      tools: null,
      method: 'server',
    })
  })

  it('takes --from-pglite over the table version', () => {
    expect(resolveUpgradeSource('17', '0.3.16')).toMatchObject({ pglite: '0.3.16', method: 'wasm' })
  })

  it('refuses a version range', () => {
    expect(() => resolveUpgradeSource('16', '^0.2.0')).toThrow(expect.objectContaining({ code: 'USAGE' }))
  })
})

describe('backupPath', () => {
  it('names the backup after the data directory, major and time', () => {
    expect(backupPath('/x/data', '16', NOW)).toBe('/x/data-pg16-backup-2026-11-28T10-20-30-456Z/data')
  })
})

it('hashes the same table inventory when identifier quoting changes', async () => {
  await withTempInstance({}, async ({ pglite }) => {
    await pglite.exec('CREATE TABLE public.example (id integer); INSERT INTO public.example VALUES (1)')
    const identifier = `SELECT format('%I.%I', 'public', 'example') AS name`
    expect((await pglite.query(identifier)).rows).toEqual([
      { name: 'public.example' },
    ])
    const inventory = await tableInventory(pglite)

    await pglite.exec('SET quote_all_identifiers TO on')
    expect((await pglite.query(identifier)).rows).toEqual([
      { name: '"public"."example"' },
    ])
    expect(await tableInventory(pglite)).toEqual(inventory)
  })
})

describe('runUpgrade', () => {
  it('dumps a copy, moves the original to a backup and restores into a new directory', async () => {
    await oldDataDir('17')
    const warnings: string[] = []
    const phases: string[] = []
    const result = await runUpgrade(target(), {
      installOld,
      dumpOld: dumpWriting(DUMP),
      now: () => NOW,
      logger: {
        ...silentLogger,
        warn: message => warnings.push(message),
      },
      onProgress: progress => phases.push(progress.phase),
    })

    const backupDir = backupPath(dataDir, '17', NOW)
    expect(result).toMatchObject({
      fromMajor: '17',
      toMajor: PG_MAJOR,
      backupDir,
      dataDir,
      sourceTableCount: 2,
      sourceRowCount: 4,
      tableCount: 2,
      rowCount: 4,
      skippedSettings: 2,
    })
    expect(phases).toEqual([
      'install',
      'copy',
      'dump',
      'restore',
      'verify',
    ])
    expect(warnings).toHaveLength(2)
    expect(warnings.join('\n')).toContain('no_such_setting_in_this_major')

    expect(installs.map(install => install.packages)).toEqual([
      ['@electric-sql/pglite@0.4.6', '@electric-sql/pglite-tools@0.3.6'],
    ])
    const [dump] = dumps
    expect(dump?.dataDir).not.toBe(dataDir)
    expect(dump?.source.method).toBe('wasm')
    expect(dump?.packageEntry).toMatch(/src\/index\.ts$/)

    expect(await readFile(join(backupDir, 'marker'), 'utf8')).toBe('original')
    expect((await readFile(join(dataDir, 'PG_VERSION'), 'utf8')).trim()).toBe(PG_MAJOR)
    const rows = await withTempInstance({ dataDir }, async ({ pglite }) => (await pglite.query('SELECT name FROM public.item ORDER BY id')).rows)
    expect(rows).toEqual([
      { name: 'a' },
      { name: 'b' },
      { name: 'c' },
    ])
    expect((await readdir(homeDir)).filter(name => name.startsWith('upgrade-'))).toEqual([])
    expect(existsSync(join(homeDir, 'server.json'))).toBe(false)
  })

  it('returns UPGRADE_NOT_NEEDED for the current major', async () => {
    await oldDataDir(PG_MAJOR)
    await expect(runUpgrade(target(), {
      installOld,
      dumpOld: dumpWriting(DUMP),
    })).rejects.toMatchObject({ code: 'UPGRADE_NOT_NEEDED' })
    expect(installs).toEqual([])
  })

  it('returns UPGRADE_NOT_NEEDED without a database', async () => {
    await expect(runUpgrade(target(), { installOld })).rejects.toMatchObject({ code: 'UPGRADE_NOT_NEEDED' })
  })

  it('refuses an unknown major before installing anything', async () => {
    await oldDataDir('15')
    await expect(runUpgrade(target(), {
      installOld,
      dumpOld: dumpWriting(DUMP),
    })).rejects.toMatchObject({ code: 'UPGRADE_UNSUPPORTED' })
    expect(installs).toEqual([])
    expect(await siblings()).toEqual(['.sidegres', 'data'])
  })

  it('refuses memory mode', async () => {
    await expect(runUpgrade({ homeDir, dataDir: 'memory://', pgMajor: PG_MAJOR }, { installOld })).rejects.toMatchObject({ code: 'USAGE' })
  })

  it('refuses while a server holds the home', async () => {
    await oldDataDir('17')
    const home = await acquireHome(homeDir, {
      pid: process.pid,
      mode: 'server',
      port: 5432,
      hosts: ['127.0.0.1'],
      controlSocket: null,
      startedAt: new Date().toISOString(),
      toolVersion: '0.0.0',
      pgMajor: PG_MAJOR,
    })
    try {
      await expect(runUpgrade(target(), {
        installOld,
        dumpOld: dumpWriting(DUMP),
      })).rejects.toMatchObject({ code: 'HOME_IN_USE' })
    }
    finally {
      await home.release()
    }
    expect(installs).toEqual([])
  })

  it('leaves everything in place when the dump fails', async () => {
    await oldDataDir('17')
    const dumpOld: DumpOld = async () => {
      throw new Error('child exited with code 1')
    }
    await expect(runUpgrade(target(), { installOld, dumpOld })).rejects.toMatchObject({ code: 'UPGRADE_FAILED' })
    expect(await siblings()).toEqual(['.sidegres', 'data'])
    expect(await readFile(join(dataDir, 'marker'), 'utf8')).toBe('original')
    expect(await readdir(homeDir)).toEqual([])
  })

  it('keeps a flagged UPGRADE_FAILED as is and wraps others once', async () => {
    await oldDataDir('17')
    const flagged = new SidegresError('UPGRADE_FAILED', 'tool missing. Nothing was changed.', {
      details: { unchanged: true },
    })
    await expect(runUpgrade(target(), {
      installOld,
      dumpOld: async () => {
        throw flagged
      },
    })).rejects.toBe(flagged)
    await expect(runUpgrade(target(), {
      installOld,
      dumpOld: async () => {
        throw new SidegresError('UPGRADE_FAILED', 'node exited with code 1')
      },
    })).rejects.toMatchObject({
      message: 'Upgrade failed, nothing was changed: node exited with code 1',
      details: { unchanged: true },
    })
  })

  it('does not move anything when no dump file was written', async () => {
    await oldDataDir('17')
    await expect(runUpgrade(target(), {
      installOld,
      dumpOld: async () => INVENTORY,
    })).rejects.toMatchObject({ code: 'UPGRADE_FAILED' })
    expect(await siblings()).toEqual(['.sidegres', 'data'])
  })

  it('maps an install failure to UPGRADE_FAILED', async () => {
    await oldDataDir('17')
    const failingInstall = async () => {
      throw new Error('registry unreachable')
    }
    await expect(runUpgrade(target(), {
      installOld: failingInstall,
      dumpOld: dumpWriting(DUMP),
    })).rejects.toMatchObject({ code: 'UPGRADE_FAILED' })
    expect(dumps).toEqual([])
  })

  it('keeps the original in place when the staged restore fails', async () => {
    await oldDataDir('16')
    const broken = `${DUMP}INSERT INTO public.missing VALUES (1);\n`
    await expect(runUpgrade(target(), {
      installOld,
      dumpOld: dumpWriting(broken),
      now: () => NOW,
    }))
      .rejects
      .toMatchObject({
        code: 'UPGRADE_FAILED',
        message: expect.stringContaining('still in place'),
        details: { unchanged: true },
      })
    expect(await siblings()).toEqual(['.sidegres', 'data'])
    expect(await readFile(join(dataDir, 'marker'), 'utf8')).toBe('original')
    expect((await readFile(join(dataDir, 'PG_VERSION'), 'utf8')).trim()).toBe('16')
    expect(await readdir(homeDir)).toEqual([])
  })

  it('rejects changed per-table row counts even when totals match', async () => {
    await oldDataDir('17')
    const misplaced = `${DUMP}
      DELETE FROM public.item WHERE id = 3;
      INSERT INTO public.tag VALUES (2);
    `
    await expect(runUpgrade(target(), {
      installOld,
      dumpOld: dumpWriting(misplaced),
      now: () => NOW,
    })).rejects.toMatchObject({
      code: 'UPGRADE_FAILED',
      message: expect.stringContaining('restored table inventory differs'),
      details: { unchanged: true },
    })
    expect(await siblings()).toEqual(['.sidegres', 'data'])
    expect(await readFile(join(dataDir, 'marker'), 'utf8')).toBe('original')
  })

  it.skipIf(process.platform === 'win32')('keeps permissive old modes within a private backup wrapper', async () => {
    await oldDataDir('17')
    await chmod(dataDir, 0o755)
    const { backupDir } = await runUpgrade(target(), {
      installOld,
      dumpOld: dumpWriting(DUMP),
      now: () => NOW,
    })
    expect((await stat(dirname(backupDir))).mode & 0o777).toBe(0o700)
    expect((await stat(backupDir)).mode & 0o777).toBe(0o755)
    expect((await stat(dataDir)).mode & 0o777).toBe(0o700)
  })

  it('retains the data lease and staging when the staged engine cannot close', async () => {
    await oldDataDir('17')
    const { staged } = upgradePaths(dataDir)
    const witness = join(staged, 'engine-witness')
    const failure = new EngineDisposalError(new Error('staged engine could not close'))
    vi.mocked(withTempInstance).mockImplementationOnce(async () => {
      await mkdir(staged)
      await writeFile(witness, 'preserve this directory')
      throw failure
    })

    await expect(runUpgrade(target(), {
      installOld,
      dumpOld: dumpWriting(DUMP),
      now: () => NOW,
    })).rejects.toBe(failure)
    expect(await readFile(join(dataDir, 'marker'), 'utf8')).toBe('original')
    expect(await readFile(witness, 'utf8')).toBe('preserve this directory')
    expect(await readdir(homeDir)).toEqual([])

    await expect(openOffline({
      dir: join(caseDir, 'other-home'),
      dataDir,
    })).rejects.toMatchObject({ code: 'HOME_IN_USE' })
  })

  it('names the abort when the staged restore is aborted', async () => {
    await oldDataDir('17')
    const controller = new AbortController()
    await expect(runUpgrade(target(), {
      installOld,
      dumpOld: dumpWriting(DUMP),
      signal: controller.signal,
      onProgress: (progress) => {
        if (progress.phase === 'restore') {
          controller.abort()
        }
      },
    })).rejects.toMatchObject({
      code: 'UPGRADE_FAILED',
      message: expect.stringContaining('aborted during the restore'),
    })
    expect(await siblings()).toEqual(['.sidegres', 'data'])
    expect(await readFile(join(dataDir, 'marker'), 'utf8')).toBe('original')
  })

  it('rolls back a publish failure after moving the original', async () => {
    await oldDataDir('17')
    await expect(runUpgrade(target(), {
      installOld,
      dumpOld: dumpWriting(DUMP),
      now: () => NOW,
      onStep: (step) => {
        if (step === 'renamed-old') {
          throw new Error('injected publish failure')
        }
      },
    })).rejects.toMatchObject({
      code: 'UPGRADE_FAILED',
      message: expect.stringContaining('injected publish failure'),
    })
    expect(await siblings()).toEqual(['.sidegres', 'data'])
    expect(await readFile(join(dataDir, 'marker'), 'utf8')).toBe('original')
  })

  it('preserves an existing backup at the selected path', async () => {
    await oldDataDir('17')
    const backupDir = upgradeBackupPath(dataDir, '17', NOW)
    await mkdir(backupDir)
    await expect(runUpgrade(target(), {
      installOld,
      dumpOld: dumpWriting(DUMP),
      now: () => NOW,
    })).rejects.toMatchObject({
      code: 'UPGRADE_FAILED',
      message: expect.stringContaining('Backup already exists'),
    })
    expect(await readdir(backupDir)).toEqual([])
    expect(await readFile(join(dataDir, 'marker'), 'utf8')).toBe('original')
    expect(await siblings()).toEqual(['.sidegres', 'data', 'data-pg17-backup-2026-11-28T10-20-30-456Z'])
  })

  it('leaves an unrelated sibling directory untouched during recovery', async () => {
    await oldDataDir('17')
    const { work } = upgradePaths(dataDir)
    await mkdir(work)
    await writeFile(join(work, 'unrelated'), 'keep')
    await recoverSwap(dataDir)
    expect(await readFile(join(work, 'unrelated'), 'utf8')).toBe('keep')
    expect(await readFile(join(dataDir, 'marker'), 'utf8')).toBe('original')
  })

  it.each([
    '{',
    JSON.stringify({
      major: '17',
      createdAt: NOW.toISOString(),
      version: 1,
      dataDir: '/another/database',
    }),
  ])('leaves the upgrade workspace intact when the marker is untrusted (%s)', async (claim) => {
    await oldDataDir('17')
    const { marker, staged } = upgradePaths(dataDir)
    await mkdir(staged, { recursive: true })
    await writeFile(marker, claim)
    await writeFile(join(staged, 'unrelated'), 'keep')
    await recoverSwap(dataDir)
    expect(await readFile(marker, 'utf8')).toBe(claim)
    expect(await readFile(join(staged, 'unrelated'), 'utf8')).toBe('keep')
  })

  it('removes only the known staging files after validating the marker', async () => {
    await oldDataDir('17')
    const { work, staged } = upgradePaths(dataDir)
    await mkdir(staged, { recursive: true })
    await recordUpgradeBackup(dataDir, '17', NOW)
    await writeFile(join(staged, 'example'), 'staged database')
    await writeFile(join(work, 'unrelated'), 'keep')
    await recoverSwap(dataDir)
    expect(await readdir(work)).toEqual(['unrelated'])
    expect(await readFile(join(work, 'unrelated'), 'utf8')).toBe('keep')
  })

  it.each([
    {},
    { version: 1 },
  ])('restores a verified backup using the legacy marker format %j', async (fields) => {
    const { marker, staged } = upgradePaths(dataDir)
    const backup = upgradeBackupPath(dataDir, '17', NOW)
    await mkdir(staged, { recursive: true })
    await mkdir(backup)
    await writeFile(join(backup, 'PG_VERSION'), '17\n')
    await writeFile(marker, JSON.stringify({
      ...('version' in fields
        ? { ...fields, dataDir }
        : fields),
      major: '17',
      createdAt: NOW.toISOString(),
    }))
    await recoverSwap(dataDir)
    expect(await readFile(join(dataDir, 'PG_VERSION'), 'utf8')).toBe('17\n')
    expect(await siblings()).toEqual(['data'])
  })

  it('refuses a replaced backup wrapper while the live path is missing', async () => {
    await oldDataDir('17')
    const { work } = upgradePaths(dataDir)
    await mkdir(work)
    const backup = await recordUpgradeBackup(dataDir, '17', NOW)
    const wrapper = dirname(backup)
    await rename(dataDir, backup)
    await rename(wrapper, `${wrapper}.moved`)
    await mkdir(backup, { recursive: true })
    await writeFile(join(backup, 'PG_VERSION'), '17\n')

    await expect(recoverSwap(dataDir)).rejects.toMatchObject({ code: 'UPGRADE_FAILED' })
    expect(existsSync(dataDir)).toBe(false)
    expect(await readFile(join(`${wrapper}.moved`, 'data', 'marker'), 'utf8')).toBe('original')
    expect(await readFile(join(backup, 'PG_VERSION'), 'utf8')).toBe('17\n')
  })

  it('refuses to initialize missing live data beside unowned upgrade files', async () => {
    const { work } = upgradePaths(dataDir)
    await mkdir(work)
    await writeFile(join(work, 'unrelated'), 'keep')
    await expect(recoverSwap(dataDir)).rejects.toMatchObject({ code: 'UPGRADE_FAILED' })
    expect(await readFile(join(work, 'unrelated'), 'utf8')).toBe('keep')
  })

  it('refuses with UPGRADE_FAILED when an unowned upgrade workspace is in the way', async () => {
    await oldDataDir('17')
    const { work } = upgradePaths(dataDir)
    await mkdir(work)
    await writeFile(join(work, 'unrelated'), 'keep')
    await expect(runUpgrade(target(), {
      installOld,
      dumpOld: dumpWriting(DUMP),
    })).rejects.toMatchObject({
      code: 'UPGRADE_FAILED',
      message: expect.stringContaining(work),
      details: { dataDir, work, unchanged: true },
    })
    expect(installs).toEqual([])
    expect(await readFile(join(work, 'unrelated'), 'utf8')).toBe('keep')
    expect(await readFile(join(dataDir, 'marker'), 'utf8')).toBe('original')
  })

  it('runs the method preflight before installing', async () => {
    await oldDataDir('16')
    const server: UpgradeMethod = {
      packages: () => ['x@1.0.0'],
      preflight: async () => {
        throw Object.assign(new Error('pg_dump not found'), { code: 'ENOENT' })
      },
      dump: dumpWriting(DUMP),
    }
    await expect(runUpgrade(target(), {
      installOld,
      methods: { server },
    })).rejects.toMatchObject({ code: 'UPGRADE_FAILED' })
    expect(installs).toEqual([])
  })

  it('uses the method for the source major', async () => {
    await oldDataDir('16')
    const server: UpgradeMethod = {
      packages: source => [`@electric-sql/pglite@${source.pglite}`],
      dump: dumpWriting(DUMP),
    }
    const result = await runUpgrade(target(), {
      installOld,
      methods: { server },
      now: () => NOW,
    })
    expect(result.source.method).toBe('server')
    expect(installs[0]?.packages).toEqual(['@electric-sql/pglite@0.2.13'])
    expect(await siblings()).toEqual(['.sidegres', 'data', 'data-pg16-backup-2026-11-28T10-20-30-456Z'])
  })
})
