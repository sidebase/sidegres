import type { TransferIo } from '../../../src/cli/transfer.ts'
import type { SidegresServer } from '../../../src/index.ts'
import { copyFile, mkdir, realpath, rename, stat, symlink, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { join, normalize } from 'pathe'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { resetCommandRun } from '../../../src/cli/commands/reset.ts'
import { readServerInfo } from '../../../src/home/index.ts'
import { createServer } from '../../../src/index.ts'
import { killCliServers, runCli } from '../../helpers/cli.ts'
import { WireClient } from '../../helpers/wire.ts'
import { tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('target-safety')
const servers: SidegresServer[] = []

afterEach(async () => {
  await killCliServers()
  await Promise.all(servers.splice(0).map(server => server.close()))
})
afterAll(dirs.cleanup)

async function start(options: Parameters<typeof createServer>[0]) {
  const server = await createServer({
    port: 0,
    hosts: ['127.0.0.1'],
    ...options,
  })
  servers.push(server)
  return server
}

async function query(server: SidegresServer, sql: string) {
  const client = await WireClient.connect(server.port)
  try {
    return (await client.query(sql)).rows
  }
  finally {
    client.close()
  }
}

function io(cwd: string, ask: TransferIo['ask']): TransferIo {
  return {
    stdout: {
      write() {},
    },
    stderr: {
      write() {},
    },
    interactive: true,
    ask,
    cwd,
    setExitCode() {},
    onInterrupt: () => () => {},
    exit: () => { throw new Error('Unexpected exit') },
  }
}

describe('cli target safety', () => {
  it('rejects malformed arguments before resetting or stopping the default server', async () => {
    const cwd = await dirs.create('malformed')
    const server = await start({
      dir: join(cwd, '.sidegres'),
    })
    await query(server, 'CREATE TABLE item (id int); INSERT INTO item VALUES (1)')

    for (const { args, message } of [
      {
        args: ['reset', '--yes', '--too=base'],
        message: 'Unknown option --too',
      },
      {
        args: ['reset', '--yes', 'base'],
        message: 'Unexpected positional argument "base"',
      },
      {
        args: ['reset', '--yes', '--no-to'],
        message: 'Invalid negation --no-to',
      },
      {
        args: ['reset', '--yes', '--to'],
        message: 'Option --to requires a value',
      },
      {
        args: ['reset', '--yes=maybe'],
        message: 'Option --yes expects true or false',
      },
      {
        args: ['stop', '--paort=5432'],
        message: 'Unknown option --paort',
      },
    ]) {
      expect(await runCli(args, { cwd })).toMatchObject({
        code: 2,
        stderr: expect.stringContaining(`USAGE: ${message}`),
      })
      expect(await query(server, 'SELECT id FROM item')).toEqual([
        ['1'],
      ])
    }
  })

  it('requires nested command options after the subcommand and accepts short flags and literal names', async () => {
    const cwd = await dirs.create('nested')
    const server = await start({
      dir: join(cwd, '.sidegres'),
    })
    const save = await runCli([
      'snapshot',
      'save',
      `-yp${server.port}`,
      '--',
      '--version',
    ], { cwd })
    expect(save.code, save.stderr).toBe(0)
    expect(save.stdout).toContain('--version.tgz')
    expect(await runCli([
      'snapshot',
      `--port=${server.port}`,
      'delete',
      '--',
      '--version',
    ], { cwd })).toMatchObject({
      code: 2,
      stderr: expect.stringContaining('after the subcommand'),
    })
    expect(await server.transfer.snapshotList()).toMatchObject([
      { name: '--version' },
    ])
  })

  it('never resets a stopped disk home when a port is set by flag or environment', async () => {
    const dir = join(await dirs.create('offline'), 'home')
    const first = await start({ dir })
    const port = String(first.port)
    await query(first, 'CREATE TABLE item (id int); INSERT INTO item VALUES (1)')
    await first.close()

    expect(await runCli([
      'reset',
      '--yes',
      '--dir',
      dir,
      '--port',
      port,
    ])).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('NOT_RUNNING'),
    })
    expect(await runCli(['reset', '--yes', '--dir', dir], {
      env: { SIDEGRES_PORT: port },
    })).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('NOT_RUNNING'),
    })

    const reopened = await start({ dir })
    expect(await query(reopened, 'SELECT id FROM item')).toEqual([
      ['1'],
    ])
  })

  it('rejects port zero without resetting the selected disk home', async () => {
    const cwd = await dirs.create('zero')
    const dir = join(cwd, '.sidegres')
    const server = await start({ dir })
    await query(server, 'CREATE TABLE item (id int); INSERT INTO item VALUES (1)')
    const reset = ['reset', '--yes']
    for (const { args, env } of [
      {
        args: [...reset, '--port', '0'],
      },
      {
        args: [...reset, '--port=0'],
      },
      {
        args: [...reset, '-p0'],
      },
      {
        args: reset,
        env: { SIDEGRES_PORT: '0' },
      },
    ]) {
      expect(await runCli(args, { cwd, env })).toMatchObject({
        code: 2,
        stderr: expect.stringMatching(/CONFIG_INVALID[\s\S]*port 0 is only supported by start/),
      })
    }
    expect(await query(server, 'SELECT id FROM item')).toEqual([
      ['1'],
    ])

    await server.close()
    expect(await runCli(reset, {
      cwd,
      env: { SIDEGRES_PORT: '0' },
    })).toMatchObject({ code: 2 })
    const reopened = await start({ dir })
    expect(await query(reopened, 'SELECT id FROM item')).toEqual([
      ['1'],
    ])
  })

  it('refuses disagreeing home and data selectors before resetting either database', async () => {
    const root = await dirs.create('conflict')
    const disk = await start({
      dir: join(root, 'disk'),
    })
    const memory = await start({ dataDir: 'memory://' })
    await query(disk, 'CREATE TABLE item (id int); INSERT INTO item VALUES (1)')
    await query(memory, 'CREATE TABLE item (id int); INSERT INTO item VALUES (2)')

    expect(await runCli([
      'reset',
      '--yes',
      '--dir',
      disk.homeDir,
      '--port',
      String(memory.port),
    ])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining('TARGET_MISMATCH'),
    })
    expect(await runCli([
      'reset',
      '--yes',
      '--dir',
      disk.homeDir,
      '--data-dir',
      join(root, 'other'),
    ])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining('TARGET_MISMATCH'),
    })
    expect(await query(disk, 'SELECT id FROM item')).toEqual([
      ['1'],
    ])
    expect(await query(memory, 'SELECT id FROM item')).toEqual([
      ['2'],
    ])
  })

  it('matches home and data paths from configuration through symlinks', async () => {
    const root = await dirs.create('alias')
    const dir = join(root, 'home')
    const dataDir = join(root, 'data')
    const server = await start({ dir, dataDir })
    await symlink(dir, join(root, 'home-link'), 'junction')
    await symlink(dataDir, join(root, 'data-link'), 'junction')
    const config = join(root, 'sidegres.config.mjs')
    await writeFile(config, 'export default { dir: "home-link", dataDir: "data-link" }\n')

    const result = await runCli([
      'status',
      '--config',
      config,
      '--port',
      String(server.port),
      '--json',
    ])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      server: {
        homeDir: normalize(await realpath(dir)),
        dataDir: normalize(await realpath(dataDir)),
      },
    })
  })

  it('rejects a copied home record pointing at another project', async () => {
    const project = await dirs.create('copied')
    const copiedHome = join(project, '.sidegres')
    const originalHome = join(await dirs.create('original'), 'home')
    const original = await start({ dir: originalHome })
    await query(original, 'CREATE TABLE item (id int); INSERT INTO item VALUES (1)')
    await mkdir(copiedHome)
    await copyFile(join(originalHome, 'server.json'), join(copiedHome, 'server.json'))

    expect(await runCli(['reset', '--yes'], { cwd: project })).toMatchObject({
      code: 2,
      stderr: expect.stringContaining('TARGET_MISMATCH'),
    })
    expect(await query(original, 'SELECT id FROM item')).toEqual([
      ['1'],
    ])
  })

  it('shows the resolved destination and refuses a replacement server after confirmation', async () => {
    const root = await dirs.create('restart')
    const dir = join(root, 'home')
    const server = await start({ dir })
    await query(server, 'CREATE TABLE item (id int); INSERT INTO item VALUES (1)')

    const replacement = Promise.withResolvers<SidegresServer>()
    await expect(resetCommandRun({ dir }, io(root, async (question) => {
      expect(question).toContain(server.dataDir)
      expect(question).toContain(`port ${server.port}`)
      await server.close()
      replacement.resolve(await start({ dir }))
      return 'yes'
    }))).rejects.toMatchObject({ code: 'TARGET_MISMATCH' })
    expect(await query(await replacement.promise, 'SELECT id FROM item')).toEqual([
      ['1'],
    ])
  })

  it('refuses to reset an offline data path that changes after confirmation', async () => {
    const root = await dirs.create('offline-alias')
    const dir = join(root, 'home')
    const dataDir = join(root, 'data')
    const otherDir = join(root, 'other')
    const first = await start({ dir, dataDir })
    const other = await start({
      dir: join(root, 'other-home'),
      dataDir: otherDir,
    })
    await query(other, 'CREATE TABLE item (id int); INSERT INTO item VALUES (2)')
    await Promise.all([
      first.close(),
      other.close(),
    ])

    await expect(resetCommandRun({ dir, 'data-dir': dataDir }, io(root, async (question) => {
      expect(question).toContain(dataDir)
      await rename(dataDir, `${dataDir}-old`)
      await symlink(otherDir, dataDir, 'junction')
      return 'yes'
    }))).rejects.toMatchObject({ code: 'TARGET_MISMATCH' })
    const reopened = await start({
      dir: join(root, 'other-home'),
      dataDir: otherDir,
    })
    expect(await query(reopened, 'SELECT id FROM item')).toEqual([
      ['2'],
    ])
  })

  it('stops only the selected embedded instance and waits for cleanup', async () => {
    const root = await dirs.create('embedded')
    const healthFile = join(root, 'health')
    const first = await start({
      dir: join(root, 'first'),
      healthFile,
    })
    const second = await start({
      dir: join(root, 'second'),
    })

    expect(await runCli(['stop', '--dir', first.homeDir])).toMatchObject({
      code: 0,
      stdout: `stopped (pid ${process.pid})\n`,
    })
    expect(await readServerInfo(first.homeDir)).toBeNull()
    await expect(stat(healthFile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await query(second, 'SELECT 2')).toEqual([
      ['2'],
    ])
    const restarted = await start({ dir: first.homeDir })
    expect(await query(restarted, 'SELECT 1')).toEqual([
      ['1'],
    ])
  })
})
