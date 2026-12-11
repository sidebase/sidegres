import type { TransferIo } from '../../../src/cli/transfer.ts'
import type { UpgradeHome, UpgradeOptions, UpgradeResult } from '../../../src/upgrade/index.ts'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'
import { describe, expect, it } from 'vitest'
import { upgradeCommandFor, withUpgradeCommand } from '../../../src/cli/commands/start.ts'
import { renderUpgradeResult, upgradeCommandRun } from '../../../src/cli/commands/upgrade.ts'
import { formatError } from '../../../src/cli/exitCodes.ts'
import { PG_MAJOR } from '../../../src/database/index.ts'
import { SidegresError } from '../../../src/errors.ts'
import { canonicalPath } from '../../../src/home/index.ts'
import { resolveUpgradeSource } from '../../../src/upgrade/index.ts'

const DIR = fileURLToPath(new URL('../../.tmp/cli-upgrade', import.meta.url))

function io() {
  const out: string[] = []
  const err: string[] = []
  const value: TransferIo = {
    stdout: {
      write: chunk => out.push(chunk),
    },
    stderr: {
      write: chunk => err.push(chunk),
    },
    interactive: false,
    ask: async () => '',
    cwd: DIR,
    setExitCode: () => {},
    onInterrupt: () => () => {},
    exit: () => {},
  }
  return {
    value,
    stdout: () => out.join(''),
    stderr: () => err.join(''),
  }
}

function result(overrides: Partial<UpgradeResult> = {}): UpgradeResult {
  return {
    fromMajor: '17',
    toMajor: PG_MAJOR,
    source: resolveUpgradeSource('17'),
    dataDir: join(DIR, 'h', 'data'),
    backupDir: join(DIR, 'h', 'data-pg17-backup-x'),
    sourceTableCount: 2,
    sourceRowCount: 8,
    tableCount: 2,
    rowCount: 8,
    statementCount: 20,
    skippedSettings: 0,
    durationMs: 1500,
    ...overrides,
  }
}

describe('upgrade command', () => {
  it('runs the upgrade on the resolved home and prints progress and the summary', async () => {
    const calls: Array<{ target: UpgradeHome, options: UpgradeOptions }> = []
    const terminal = io()
    await upgradeCommandRun({
      'dir': join(DIR, 'h'),
      'from-pglite': '0.4.6',
    }, terminal.value, {
      run: async (target, options = {}) => {
        calls.push({ target, options })
        options.onProgress?.({ phase: 'install', detail: '@electric-sql/pglite@0.4.6' })
        options.onProgress?.({ phase: 'dump' })
        return result({ skippedSettings: 1 })
      },
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.target).toEqual({
      homeDir: join(DIR, 'h'),
      dataDir: join(DIR, 'h', 'data'),
      pgMajor: PG_MAJOR,
    })
    expect(calls[0]?.options.fromPglite).toBe('0.4.6')
    const home = await canonicalPath(join(DIR, 'h'))
    expect(terminal.stderr()).toBe(`Target ${join(home, 'data')} (offline home ${home})\n  installing @electric-sql/pglite@0.4.6\n  dumping the old database\n`)
    expect(terminal.stdout()).toContain(`upgraded Postgres 17 → ${PG_MAJOR}`)
    expect(terminal.stdout()).toContain('backup      ')
    expect(terminal.stdout()).toContain('skipped     1 settings')
    expect(terminal.stdout()).toContain('Delete the backup once')
  })

  it('aborts the run on Ctrl+C and unsubscribes afterwards', async () => {
    const terminal = io()
    let interrupt: (() => void) | undefined
    let unsubscribed = false
    terminal.value.onInterrupt = (abort) => {
      interrupt = abort
      return () => {
        unsubscribed = true
      }
    }
    let aborted = false
    await expect(upgradeCommandRun({
      dir: join(DIR, 'h'),
    }, terminal.value, {
      run: async (_target, options = {}) => {
        interrupt?.()
        aborted = options.signal?.aborted === true
        throw new SidegresError('ABORTED', 'The upgrade was aborted')
      },
    })).rejects.toMatchObject({ code: 'ABORTED' })
    expect(aborted).toBe(true)
    expect(terminal.stderr()).toContain('\ninterrupted; stopping the upgrade\n')
    expect(unsubscribed).toBe(true)
  })

  it('prints a note and succeeds when no upgrade is needed', async () => {
    const terminal = io()
    await upgradeCommandRun({
      dir: join(DIR, 'h'),
    }, terminal.value, {
      run: async () => {
        throw new SidegresError('UPGRADE_NOT_NEEDED', 'already uses Postgres 18; nothing to upgrade')
      },
    })
    expect(terminal.stdout()).toBe('note: already uses Postgres 18; nothing to upgrade\n')
  })

  it('passes other errors on for runCommand', async () => {
    const terminal = io()
    await expect(upgradeCommandRun({
      dir: join(DIR, 'h'),
    }, terminal.value, {
      run: async () => {
        throw new SidegresError('UPGRADE_UNSUPPORTED', 'No known PGlite version reads Postgres 15')
      },
    })).rejects.toMatchObject({ code: 'UPGRADE_UNSUPPORTED' })
  })

  it('needs a value for --from-pglite', async () => {
    await expect(upgradeCommandRun({
      'dir': join(DIR, 'h'),
      'from-pglite': '',
    }, io().value, {
      run: async () => result(),
    }))
      .rejects
      .toMatchObject({ code: 'USAGE' })
  })

  it('shows verified counts for an empty database', () => {
    expect(renderUpgradeResult(result({
      sourceTableCount: 0,
      sourceRowCount: 0,
      tableCount: 0,
      rowCount: 0,
    }))).toContain('  before      0 tables, 0 rows')
  })
})

describe('upgrade exit codes and hints', () => {
  it.each([
    ['HOME_IN_USE', 3],
    ['UPGRADE_NOT_NEEDED', 0],
    ['UPGRADE_UNSUPPORTED', 17],
    ['UPGRADE_FAILED', 18],
  ])('%s exits %i', (code, exitCode) => {
    expect(formatError(new SidegresError(code, 'x')).exitCode).toBe(exitCode)
  })

  it('suggests --from-pglite for an unsupported major', () => {
    expect(formatError(new SidegresError('UPGRADE_UNSUPPORTED', 'x')).lines.at(-1)).toContain('--from-pglite')
  })

  it('says the original is unchanged unless moving it back failed', () => {
    expect(formatError(new SidegresError('UPGRADE_FAILED', 'x')).lines.at(-1)).toContain('unchanged')
    expect(formatError(new SidegresError('UPGRADE_FAILED', 'x', {
      details: { rolledBack: false },
    })).lines).toEqual(['error UPGRADE_FAILED: x'])
  })
})

describe('upgrade command in PG_MAJOR_MISMATCH', () => {
  it('repeats the location flags, quoted when needed', () => {
    expect(upgradeCommandFor({})).toBe('sidegres upgrade')
    expect(upgradeCommandFor({ dir: './.sidegres', dataDir: 'my data', config: 'it\'s.ts' }))
      .toBe('sidegres upgrade --dir ./.sidegres --data-dir \'my data\' --config \'it\'\\\'\'s.ts\'')
  })

  it('names the exact command in the message and the hint', () => {
    const mismatch = new SidegresError('PG_MAJOR_MISMATCH', 'Data dir is Postgres 17. Run `sidegres upgrade` to convert it.', {
      details: { found: '17' },
    })
    const error = withUpgradeCommand(mismatch, { dataDir: 'pg' })
    expect(error).toMatchObject({
      code: 'PG_MAJOR_MISMATCH',
      message: 'Data dir is Postgres 17. Run `sidegres upgrade --data-dir pg` to convert it.',
      details: { found: '17', upgradeCommand: 'sidegres upgrade --data-dir pg' },
    })
    expect(formatError(error).lines.at(-1)).toBe('  upgrading keeps a backup of the original data directory')
    expect(formatError(error).exitCode).toBe(4)
  })

  it('leaves other errors alone', () => {
    const other = new SidegresError('PORT_IN_USE', 'x')
    expect(withUpgradeCommand(other, { dir: 'h' })).toBe(other)
  })
})
