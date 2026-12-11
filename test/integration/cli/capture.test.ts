import { writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { killCliServers, queryCli as query, runCli, startCli } from '../../helpers/cli.ts'
import { tempDirs } from '../home/helpers.ts'

const TIMEOUT_MS = 240_000
const dirs = tempDirs('cli-capture')
afterEach(killCliServers)
afterAll(dirs.cleanup)

function json(stdout: string): unknown {
  return JSON.parse(stdout)
}

describe('cli: capture', { timeout: TIMEOUT_MS }, () => {
  it('captures online, applies the delta to the earlier state, then works offline', async () => {
    const root = await dirs.create('capture')
    const dir = join(root, 'home')
    const at = ['--dir', dir]
    const server = await startCli(at)
    await query(server.port, `CREATE TABLE item (id serial PRIMARY KEY, name text); INSERT INTO item (name) VALUES ('a'), ('b')`)
    expect((await runCli(['snapshot', 'save', 'before', ...at])).code).toBe(0)

    const started = await runCli(['capture', 'start', ...at])
    expect(started.code).toBe(0)
    expect(started.stdout).toMatch(/^capturing since \d\d:\d\d:\d\d/)
    expect((await runCli(['capture', 'start', ...at])).code).toBe(14)
    expect(json((await runCli(['capture', 'status', '--json', ...at])).stdout)).toMatchObject({ baseline: '@capture' })
    expect(json((await runCli(['status', '--json', ...at])).stdout)).toMatchObject({
      capture: { baseline: '@capture' },
    })

    await query(server.port, `INSERT INTO item (name) VALUES ('c'); UPDATE item SET name = 'A' WHERE id = 1; DELETE FROM item WHERE id = 2`)
    const stopped = await runCli(['capture', 'stop', 'd.sql', ...at], { cwd: root })
    expect(stopped.code).toBe(0)
    expect(stopped.stdout).toContain(join(root, 'd.sql'))
    expect(stopped.stdout).toContain('public.item  +1 ~1 -1')
    expect((await runCli(['capture', 'stop', ...at])).code).toBe(15)
    expect((await runCli(['capture', 'status', ...at])).stdout).toBe('no capture active\n')

    expect((await runCli([
      'export',
      'since.sql',
      '--since',
      'before',
      ...at,
    ], { cwd: root })).code).toBe(0)
    expect((await runCli([
      'export',
      'since.sql',
      '--since',
      'nothing',
      '--force',
      ...at,
    ], { cwd: root })).code).toBe(8)

    expect((await runCli([
      'snapshot',
      'restore',
      'before',
      '--yes',
      ...at,
    ])).code).toBe(0)
    const imported = await runCli(['import', 'd.sql', ...at], { cwd: root })
    expect(imported.code).toBe(0)
    expect(imported.stdout).toContain('applied     3')
    expect((await query(server.port, 'SELECT id, name FROM item ORDER BY id')).rows).toEqual([
      { id: 1, name: 'A' },
      { id: 3, name: 'c' },
    ])

    expect((await runCli(['capture', 'start', ...at])).code).toBe(0)
    await query(server.port, 'ALTER TABLE item ADD COLUMN note integer')
    const mismatch = await runCli(['capture', 'stop', 'm.sql', ...at], { cwd: root })
    expect(mismatch.code).not.toBe(0)
    expect(mismatch.stderr).toContain('error SCHEMA_MISMATCH')
    expect(mismatch.stderr).toContain('  only in current:  public.item.note integer')
    expect((await runCli(['capture', 'stop', '--discard', ...at])).code).toBe(0)
    await query(server.port, 'ALTER TABLE item DROP COLUMN note')

    server.child.kill('SIGTERM')
    await server.result
    expect((await runCli(['capture', 'start', ...at])).code).toBe(0)
    expect((await runCli(['capture', 'status', ...at])).stdout).toMatch(/^capturing since/)
    const discarded = await runCli(['capture', 'stop', '--discard', ...at])
    expect(discarded).toMatchObject({ code: 0, stdout: 'capture discarded\n' })

    await writeFile(join(dir, 'capture.json'), 'not json')
    expect(json((await runCli(['status', '--json', ...at])).stdout)).toMatchObject({
      capture: null,
      captureProblem: expect.stringContaining('not valid JSON'),
    })
    const status = await runCli(['capture', 'status', ...at])
    expect(status.stdout).toBe('no capture active\n')
    expect(status.stderr).toContain('warning: ignoring the capture')
  })
})
