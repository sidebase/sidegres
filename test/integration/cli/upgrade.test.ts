import { execFileSync } from 'node:child_process'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'
import pg from 'pg'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { PG_MAJOR } from '../../../src/database/index.ts'
import { killCliServers, runCli, startCli } from '../../helpers/cli.ts'
import { tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('cli-upgrade')

afterEach(killCliServers)
afterAll(dirs.cleanup)

it('ignores SIDEGRES_PORT when resolving an offline upgrade', async () => {
  const cwd = await dirs.create('offline-target')
  const result = await runCli(['upgrade'], {
    cwd,
    env: { SIDEGRES_PORT: 'invalid' },
  })
  expect(result.code, result.stderr).toBe(0)
  expect(result.stdout, result.stderr).toContain('nothing to upgrade')
})

describe('cli: upgrade', {
  tags: ['network'],
}, () => {
  it.each(['16', '17'])('upgrades a Postgres %s directory so start works again', async (major) => {
    const fixture = fileURLToPath(new URL(`../../fixtures/upgrade/pg${major}.tgz`, import.meta.url))
    const root = await dirs.create(`pg${major}`)
    const dataDir = join(root, 'pgdata')
    await mkdir(dataDir, { recursive: true })
    execFileSync('tar', ['-xzf', fixture, '-C', dataDir])

    const refused = await runCli([
      'start',
      '--data-dir',
      dataDir,
      '--port',
      '0',
      '--host',
      '127.0.0.1',
      '--no-interactive',
    ])
    expect(refused.code).toBe(4)
    expect(refused.stderr).toContain(`Run \`sidegres upgrade --data-dir ${dataDir}\``)

    const upgraded = await runCli(['upgrade', '--data-dir', dataDir])
    expect(upgraded.stderr).not.toContain('error')
    expect(upgraded.code).toBe(0)
    expect(upgraded.stdout).toContain(`upgraded Postgres ${major} → ${PG_MAJOR}`)
    expect(upgraded.stdout).toContain('2 tables, 8 rows')
    expect(upgraded.stderr).toContain('dumping the old database')

    const backups = (await readdir(root)).filter(name => name.startsWith(`pgdata-pg${major}-backup-`))
    expect(backups).toHaveLength(1)
    expect((await readFile(join(root, backups[0] ?? '', 'data', 'PG_VERSION'), 'utf8')).trim()).toBe(major)
    expect(upgraded.stdout).toContain(join(root, backups[0] ?? '', 'data'))

    const again = await runCli(['upgrade', '--data-dir', dataDir], {
      env: { SIDEGRES_PORT: 'invalid' },
    })
    expect(again.code).toBe(0)
    expect(again.stdout).toMatch(/^note: .*nothing to upgrade/)

    const server = await startCli(['--data-dir', dataDir])
    const client = new pg.Client({
      host: '127.0.0.1',
      port: server.port,
      user: 'postgres',
      database: 'postgres',
    })
    await client.connect()
    try {
      const { rows } = await client.query('SELECT a.name, count(n.id)::int AS notes FROM author a LEFT JOIN note n ON n.author_id = a.id GROUP BY a.name ORDER BY a.name')
      expect(rows).toEqual([
        { name: 'Ada', notes: 2 },
        { name: 'Grace', notes: 2 },
        { name: 'Linus', notes: 1 },
      ])
    }
    finally {
      await client.end()
    }
    server.child.kill('SIGTERM')
    expect((await server.result).code).toBe(0)
  })
})
