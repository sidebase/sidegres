import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { killCliServers, queryCli as query, runCli, startCli } from '../../helpers/cli.ts'
import { tempDirs } from '../home/helpers.ts'

/** Each command boots the CLI (and offline also PGlite); slow when the suite runs in parallel. */
const TIMEOUT_MS = 180_000
const dirs = tempDirs('cli-transfer')
afterEach(killCliServers)
afterAll(dirs.cleanup)

function json(stdout: string): unknown {
  return JSON.parse(stdout)
}

describe('cli: transfer commands', { timeout: TIMEOUT_MS }, () => {
  it('refuses an import beside a --memory server instead of creating a new database; --dir creates one', async () => {
    const root = await dirs.create('import-memory')
    const server = await startCli(['--memory'], { cwd: root })
    await writeFile(join(root, 'd.sql'), 'CREATE TABLE item (id int);\nINSERT INTO item VALUES (1);\n')

    const refused = await runCli(['import', 'd.sql', '--merge', '-y'], { cwd: root })
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('error NOT_RUNNING')
    expect(refused.stderr).toContain('pass the --port it printed')
    expect(existsSync(join(root, '.sidegres', 'data'))).toBe(false)

    const online = await runCli([
      'import',
      'd.sql',
      '--merge',
      '-y',
      '--port',
      String(server.port),
    ], { cwd: root })
    expect(online.code).toBe(0)
    expect((await query(server.port, 'SELECT count(*)::int AS n FROM item')).rows).toEqual([
      { n: 1 },
    ])

    const created = await runCli([
      'import',
      'd.sql',
      '--merge',
      '-y',
      '--dir',
      join(root, 'fresh'),
    ], { cwd: root })
    expect(created.code).toBe(0)
    expect(existsSync(join(root, 'fresh', 'data', 'PG_VERSION'))).toBe(true)
  })

  it('works online through the control socket', async () => {
    const root = await dirs.create('online')
    const dir = join(root, 'home')
    const server = await startCli(['--dir', dir])
    const at = ['--dir', dir]
    await query(server.port, `CREATE TABLE item (id int primary key); INSERT INTO item VALUES (1), (2)`)

    const save = await runCli(['snapshot', 'save', 'a', ...at])
    expect(save).toMatchObject({ code: 0 })
    expect(save.stdout).toContain('snapshot saved')
    expect(save.stdout).toContain('rows        2')
    await query(server.port, 'DROP TABLE item')

    expect(await runCli(['snapshot', 'restore', 'a', ...at])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining('error USAGE'),
    })
    const restore = await runCli([
      'snapshot',
      'restore',
      'a',
      '--yes',
      ...at,
    ])
    expect(restore.code).toBe(0)
    expect(restore.stderr).toContain('swapping data directory')
    expect((await query(server.port, 'SELECT count(*)::int AS n FROM item')).rows).toEqual([
      { n: 2 },
    ])

    expect(json((await runCli(['snapshot', 'list', '--json', ...at])).stdout)).toMatchObject([
      { name: 'a', origin: 'manual', rowCount: 2 },
    ])

    const exported = await runCli(['export', 'out.tgz', ...at], { cwd: root })
    expect(exported.code).toBe(0)
    expect(exported.stdout).toContain(join(root, 'out.tgz'))
    expect(exported.stderr).toContain('archiving data directory')
    expect((await runCli(['export', 'out.tgz', ...at], { cwd: root })).code).toBe(7)

    expect((await runCli(['import', 'out.tgz', ...at], { cwd: root })).code).toBe(2)
    expect((await runCli(['import', 'out.tgz', '--merge', ...at], { cwd: root })).code).toBe(2)
    await query(server.port, 'DELETE FROM item')
    expect((await runCli([
      'import',
      'out.tgz',
      '--replace',
      ...at,
    ], { cwd: root })).code).toBe(0)
    expect((await query(server.port, 'SELECT count(*)::int AS n FROM item')).rows).toEqual([
      { n: 2 },
    ])

    const status = json((await runCli(['status', '--json', ...at])).stdout)
    expect(status).toMatchObject({
      running: true,
      snapshots: [
        { name: 'a' },
        { name: '@import' },
      ],
    })

    expect((await runCli(['reset', '--yes', ...at])).code).toBe(0)
    await expect(query(server.port, 'SELECT 1 FROM item')).rejects.toThrow('item')
    expect((await runCli(['snapshot', 'delete', 'a', ...at])).code).toBe(0)
    expect((await runCli(['snapshot', 'delete', 'a', ...at])).code).toBe(8)
    expect((await runCli(['snapshot', 'save', '@import', ...at])).code).toBe(2)
  })

  it('reaches an in-memory server with --port', async () => {
    const server = await startCli()
    await query(server.port, 'CREATE TABLE t (id int); INSERT INTO t VALUES (1)')
    expect((await runCli([
      'snapshot',
      'save',
      'm',
      '--port',
      String(server.port),
    ])).code).toBe(0)
    expect(json((await runCli([
      'snapshot',
      'list',
      '--json',
      '--port',
      String(server.port),
    ])).stdout)).toMatchObject([
      { name: 'm', rowCount: 1 },
    ])
  })

  it('works offline on the home directory', async () => {
    const root = await dirs.create('offline')
    const source = join(root, 'source')
    const server = await startCli(['--dir', source])
    await query(server.port, `CREATE TABLE item (id int primary key); INSERT INTO item VALUES (1), (2), (3)`)
    expect((await runCli(['export', 'seed.tgz', '--dir', source], { cwd: root })).code).toBe(0)
    server.child.kill('SIGTERM')
    await server.result

    const at = [
      '--dir',
      join(root, 'home'),
    ]
    const imported = await runCli([
      'import',
      'seed.tgz',
      '--replace',
      ...at,
    ], { cwd: root })
    expect(imported.code).toBe(0)
    expect(imported.stdout).toContain('rows        3')
    expect((await runCli(['snapshot', 'save', 'b', ...at])).code).toBe(0)
    expect(json((await runCli(['snapshot', 'list', '--json', ...at])).stdout)).toMatchObject([
      { name: '@import' },
      { name: 'b' },
    ])

    const status = await runCli(['status', '--json', ...at])
    expect(status.code).toBe(1)
    expect(json(status.stdout)).toMatchObject({
      running: false,
      snapshots: [
        { name: '@import' },
        { name: 'b' },
      ],
    })

    const exported = await runCli(['export', 'again.tgz', ...at], { cwd: root })
    expect(exported.code).toBe(0)
    expect(exported.stdout).toContain('rows        3')
    expect((await runCli(['reset', '--yes', ...at])).code).toBe(0)
    expect((await runCli(['reset', '--to', 'b', '--yes', ...at])).stdout).toContain('rows        3')
    expect((await runCli([
      'snapshot',
      'restore',
      'b',
      '--yes',
      ...at,
    ])).code).toBe(0)
    expect((await runCli(['snapshot', 'delete', 'b', ...at])).code).toBe(0)
  })

  it('exports and imports .sql online and offline', async () => {
    const root = await dirs.create('sql')
    const dir = join(root, 'home')
    const at = ['--dir', dir]
    const server = await startCli(at)
    await query(server.port, `CREATE TABLE item (id int primary key, note text); INSERT INTO item VALUES (1, 'a;b'), (2, E'c\\nd')`)

    const exported = await runCli(['export', 'out.sql', ...at], { cwd: root })
    expect(exported.code).toBe(0)
    expect(exported.stderr).toContain('dumping SQL')
    expect(exported.stdout).toContain(join(root, 'out.sql'))
    expect((await runCli([
      'export',
      'both.sql',
      '--only-structure',
      '--only-data',
      ...at,
    ], { cwd: root })).code).toBe(2)
    expect((await runCli([
      'export',
      'schema.sql',
      '--only-structure',
      ...at,
    ], { cwd: root })).code).toBe(0)

    await query(server.port, 'DROP TABLE item')
    const merged = await runCli([
      'import',
      'out.sql',
      '--merge',
      ...at,
    ], { cwd: root })
    expect(merged.code).toBe(0)
    expect(merged.stdout).toMatch(/statements {2}\d+/)
    expect((await query(server.port, 'SELECT note FROM item ORDER BY id')).rows).toEqual([
      { note: 'a;b' },
      { note: 'c\nd' },
    ])
    const failed = await runCli([
      'import',
      'out.sql',
      '--merge',
      ...at,
    ], { cwd: root })
    expect(failed).toMatchObject({
      code: 13,
      stderr: expect.stringContaining('IMPORT_FAILED'),
    })

    await query(server.port, 'DELETE FROM item')
    const replaced = await runCli([
      'import',
      'out.sql',
      '--replace',
      ...at,
    ], { cwd: root })
    expect(replaced.code).toBe(0)
    expect(replaced.stderr).toContain('applying SQL statements')
    expect((await query(server.port, 'SELECT count(*)::int AS n FROM item')).rows).toEqual([
      { n: 2 },
    ])
    expect(json((await runCli(['snapshot', 'list', '--json', ...at])).stdout)).toMatchObject([
      { name: '@import', origin: 'import' },
    ])
    server.child.kill('SIGTERM')
    await server.result

    const other = [
      '--dir',
      join(root, 'other'),
    ]
    const offline = await runCli([
      'import',
      'schema.sql',
      '--replace',
      '--no-baseline',
      ...other,
    ], { cwd: root })
    expect(offline.code).toBe(0)
    expect(offline.stdout).toContain('tables      1')
    expect(json((await runCli(['snapshot', 'list', '--json', ...other])).stdout)).toEqual([])
    expect((await runCli([
      'export',
      'offline.sql',
      '--only-data',
      ...other,
    ], { cwd: root })).code).toBe(0)
  })

  it.each([
    { description: 'without a mode', mode: [] },
    {
      description: 'with --replace',
      mode: ['--replace'],
    },
  ])('reports missing input $description before creating the home', async ({ mode }) => {
    const root = await dirs.create('missing-import')
    const home = join(root, 'home')
    const result = await runCli([
      'import',
      'absent.sql',
      ...mode,
      '--dir',
      home,
    ], { cwd: root })
    expect(result).toMatchObject({
      code: 11,
      stderr: expect.stringContaining('error FILE_NOT_FOUND'),
    })
    expect(existsSync(home)).toBe(false)
  })

  it('passes repeated --set values to a SQL import online and offline', async () => {
    const root = await dirs.create('set')
    const at = [
      '--dir',
      join(root, 'home'),
    ]
    const file = join(root, 'params.sql')
    await writeFile(file, 'CREATE TABLE IF NOT EXISTS seed_params (target_date text, label text);\nINSERT INTO seed_params SELECT current_setting(\'demo.target_date\', true), current_setting(\'demo.label\', true);\n')
    const set = ['--set', 'demo.target_date=2026-01-31', '--set=demo.label=a=b,c']

    for (const bad of [
      ['--set', 'demo.target_date'],
      ['--set', '=x'],
      ['--set', 'target_date=x'],
    ]) {
      expect((await runCli([
        'import',
        'params.sql',
        '--replace',
        ...bad,
        ...at,
      ], { cwd: root })).code).toBe(2)
    }

    const offline = await runCli([
      'import',
      'params.sql',
      '--replace',
      ...set,
      ...at,
    ], { cwd: root })
    expect(offline.code).toBe(0)

    const server = await startCli(at)
    expect((await query(server.port, 'SELECT * FROM seed_params')).rows).toEqual([
      { target_date: '2026-01-31', label: 'a=b,c' },
    ])
    const online = await runCli([
      'import',
      'params.sql',
      '--merge',
      '--set',
      'demo.target_date=2026-02-28',
      ...at,
    ], { cwd: root })
    expect(online.code).toBe(0)
    expect((await query(server.port, 'SELECT target_date, coalesce(label, \'\') AS label FROM seed_params ORDER BY target_date')).rows).toEqual([
      { target_date: '2026-01-31', label: 'a=b,c' },
      { target_date: '2026-02-28', label: '' },
    ])
    expect((await runCli([
      'import',
      'params.sql',
      '--merge',
      '--set',
      'target_date=x',
      ...at,
    ], { cwd: root })).code).toBe(2)
  })

  it('refuses an offline export without a database instead of creating an empty one', async () => {
    const root = await dirs.create('missing')
    const missingHome = await runCli([
      'export',
      'x.tgz',
      '--dir',
      join(root, 'none'),
    ], { cwd: root })
    expect(missingHome).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('error NOT_RUNNING'),
    })
    const home = join(root, 'empty-home')
    await mkdir(home)
    const missingData = await runCli(['export', 'x.tgz', '--dir', home], { cwd: root })
    expect(missingData).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('error NOT_RUNNING'),
    })
    expect(existsSync(join(home, 'data'))).toBe(false)
    expect(existsSync(join(root, 'x.tgz'))).toBe(false)
  })
})
