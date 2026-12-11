import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { readServerInfo } from '../../../src/home/index.ts'
import { killCliServers, runCli, startCli } from '../../helpers/cli.ts'
import { deadPid, serverInfo, tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('cli-lock')
afterEach(killCliServers)
afterAll(dirs.cleanup)

describe('cli: home lock', () => {
  it('refuses a second start on the same home with exit 3, naming the pid', async () => {
    const dir = join(await dirs.create('second'), 'h')
    const first = await startCli(['--dir', dir])
    const error = await startCli(['--dir', dir]).catch((caught: unknown) => caught)
    expect(String(error)).toMatch(new RegExp(`exited with code 3: error HOME_IN_USE: .* is in use by pid ${first.child.pid} \\(server\\)`))
    expect(String(error)).toContain(`sidegres stop\` (pid ${first.child.pid})`)
  })

  it('takes over a server.json left by a dead process', async () => {
    const dir = join(await dirs.create('stale'), 'h')
    await mkdir(dir, { recursive: true })
    const pid = await deadPid()
    await writeFile(join(dir, 'server.json'), JSON.stringify(serverInfo({ pid, port: 1 })))
    const server = await startCli(['--dir', dir])
    expect(await readServerInfo(dir)).toMatchObject({ pid: server.child.pid, port: server.port, mode: 'server' })
  })
})

describe('cli: persistent data lock', () => {
  it('blocks start, offline export and upgrade from another home through a symlink', async () => {
    const dir = await dirs.create('shared')
    const dataDir = join(dir, 'data')
    const alias = join(dir, 'alias')
    const other = join(dir, 'other')
    const first = await startCli([
      '--dir',
      join(dir, 'owner'),
      '--data-dir',
      dataDir,
    ])
    await symlink(dataDir, alias, 'junction')
    const error = await startCli(['--dir', other, '--data-dir', alias]).catch((caught: unknown) => caught)
    expect(String(error)).toContain('exited with code 3: error HOME_IN_USE')
    expect(String(error)).toContain(`${dataDir} is in use by pid ${first.child.pid}`)

    for (const command of [
      [
        'export',
        join(dir, 'backup.tgz'),
      ],
      ['upgrade'],
    ]) {
      const result = await runCli([
        ...command,
        '--dir',
        other,
        '--data-dir',
        alias,
      ])
      expect(result.code).toBe(3)
      expect(result.stderr).toContain(`${dataDir} is in use by pid ${first.child.pid}`)
    }
    expect(await readServerInfo(other)).toBeNull()
  })

  it('lets a different home start after the data owner is killed', async () => {
    const dir = await dirs.create('stale-shared')
    const dataDir = join(dir, 'data')
    const first = await startCli([
      '--dir',
      join(dir, 'first'),
      '--data-dir',
      dataDir,
    ])
    first.child.kill('SIGKILL')
    expect((await first.result).signal).toBe('SIGKILL')

    const other = join(dir, 'second')
    const second = await startCli(['--dir', other, '--data-dir', dataDir])
    expect(await readServerInfo(other)).toMatchObject({ pid: second.child.pid, port: second.port })
  })
})
