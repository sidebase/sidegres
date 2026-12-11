import { join } from 'pathe'
import { afterAll, afterEach, expect, it } from 'vitest'
import { killCliServers, startCli } from '../../helpers/cli.ts'
import { WireClient } from '../../helpers/wire.ts'
import { tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('cli-durability')
afterEach(killCliServers)
afterAll(dirs.cleanup)

it('recovers an acknowledged default disk commit without a subsequent checkpoint', async () => {
  const dir = join(await dirs.create('killed'), 'h')
  const first = await startCli(['--dir', dir])
  const client = await WireClient.connect(first.port)
  try {
    expect((await client.query('SHOW synchronous_commit')).rows).toEqual([
      ['on'],
    ])
    await client.query('CREATE TABLE posts (id int)')
    await client.query('CHECKPOINT')
    await client.query('INSERT INTO posts VALUES (1)')
    await client.query('BEGIN; INSERT INTO posts VALUES (2)')
    first.child.kill('SIGKILL')
    expect((await first.result).signal).toBe('SIGKILL')
  }
  finally {
    client.close()
  }

  const restarted = await startCli(['--dir', dir])
  const reader = await WireClient.connect(restarted.port)
  try {
    expect((await reader.query('SELECT id FROM posts ORDER BY id')).rows).toEqual([
      ['1'],
    ])
  }
  finally {
    reader.close()
  }
}, 60_000)

it('accepts an explicit opt-out on disk', async () => {
  const dir = join(await dirs.create('async'), 'h')
  const server = await startCli(['--dir', dir, '--no-sync-commit'])
  const client = await WireClient.connect(server.port)
  try {
    expect((await client.query('SHOW synchronous_commit')).rows).toEqual([
      ['off'],
    ])
  }
  finally {
    client.close()
  }
})
