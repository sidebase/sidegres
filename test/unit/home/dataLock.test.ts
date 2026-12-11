import { mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { afterAll, describe, expect, it } from 'vitest'
import { acquireDataDir, acquireHome } from '../../../src/home/index.ts'
import { deadPid, serverInfo, tempDirs } from '../../integration/home/helpers.ts'

const dirs = tempDirs('persistent-lock')
afterAll(dirs.cleanup)

describe('persistent data ownership', () => {
  it('keeps a dangling symlink and the real path locked while the data directory moves', async () => {
    const dir = await dirs.create('swap')
    const dataDir = join(dir, 'data')
    const alias = join(dir, 'alias')
    await mkdir(dataDir)
    await symlink(dataDir, alias, 'junction')
    const [owner, other] = await Promise.all([
      acquireHome(join(dir, 'owner'), serverInfo()),
      acquireHome(join(dir, 'other'), serverInfo({ mode: 'offline' })),
    ])
    const lock = await acquireDataDir(alias, owner)
    expect(lock.dataDir).toBe(dataDir)
    await rename(dataDir, `${dataDir}.previous`)
    for (const path of [dataDir, alias]) {
      await expect(acquireDataDir(path, other)).rejects.toMatchObject({
        code: 'HOME_IN_USE',
        details: { dataDir, homeDir: owner.homeDir, pid: owner.info.pid },
      })
    }
    await lock.release()
    const next = await acquireDataDir(alias, other)
    await lock.release()
    await expect(acquireDataDir(dataDir, owner)).rejects.toMatchObject({ code: 'HOME_IN_USE' })
    await Promise.all([
      next.release(),
      owner.release(),
      other.release(),
    ])
  })

  it('rejects a home inside the canonical data directory via another path', async () => {
    const dir = await dirs.create('overlap')
    const dataDir = join(dir, 'data')
    const alias = join(dir, 'alias')
    await mkdir(dataDir)
    await symlink(dataDir, alias, 'junction')
    const home = await acquireHome(join(alias, 'nested'), serverInfo())
    await expect(acquireDataDir(dataDir, home)).rejects.toMatchObject({ code: 'USAGE' })
    await home.release()
  })

  it('lets one contender recover a stale owner and takeover guard', async () => {
    const dir = await dirs.create('stale')
    const dataDir = join(dir, 'data')
    const file = `${dataDir}.sidegres.lock`
    const stale = serverInfo({ pid: await deadPid() })
    await writeFile(file, JSON.stringify(stale))
    await writeFile(`${file}.takeover`, JSON.stringify({ ...stale, id: 'stale-guard' }))
    const homes = await Promise.all(Array.from({ length: 8 }, (_, index) => acquireHome(join(dir, `home-${index}`), serverInfo())))
    const outcomes = await Promise.allSettled(homes.map(home => acquireDataDir(dataDir, home)))
    const winners = outcomes.flatMap(result => result.status === 'fulfilled'
      ? [result.value]
      : [])
    expect(winners).toHaveLength(1)
    for (const result of outcomes) {
      if (result.status === 'rejected') {
        expect(result.reason).toMatchObject({ code: 'HOME_IN_USE' })
      }
    }
    const record: unknown = JSON.parse(await readFile(file, 'utf8'))
    expect(record).toMatchObject({ homeDir: homes[outcomes.findIndex(result => result.status === 'fulfilled')]?.homeDir })
    await Promise.all(winners.map(winner => winner.release()))
    await expect(readFile(`${file}.takeover`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await Promise.all(homes.map(home => home.release()))
  })

  it('leaves a replacement lock untouched when the previous owner releases', async () => {
    const dir = await dirs.create('replaced')
    const dataDir = join(dir, 'data')
    const file = `${dataDir}.sidegres.lock`
    const home = await acquireHome(join(dir, 'home'), serverInfo())
    const lock = await acquireDataDir(dataDir, home)
    const replacement = JSON.stringify({ ...home.info, id: 'another-owner' })
    await writeFile(file, replacement)
    await lock.release()
    expect(await readFile(file, 'utf8')).toBe(replacement)
    await home.release()
  })
})
