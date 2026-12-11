import { chmod, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { join } from 'pathe'
import { afterAll, describe, expect, it } from 'vitest'
import { controlSocketPath, createTempHome, findByPort, registerByPort, registryPath, removeTempHome, tempHomePath } from '../../../src/home/index.ts'
import { deadPid, serverInfo, tempDirs } from './helpers.ts'

const dirs = tempDirs('registry')

afterAll(dirs.cleanup)

describe('home: per-port registry', () => {
  it('writes <tmpdir>/sidegres/<port>.json with mode 0600 and removes it', async () => {
    const tmpDir = await dirs.create('reg')
    const info = serverInfo({ port: 54321 })
    const registration = await registerByPort(54321, info, { tmpDir })
    expect(registration.file).toBe(join(tmpDir, 'sidegres', '54321.json'))
    if (process.platform !== 'win32') {
      expect((await stat(registration.file)).mode & 0o777).toBe(0o600)
    }
    expect(JSON.parse(await readFile(registration.file, 'utf8'))).toEqual(info)
    expect(await findByPort(54321, { tmpDir })).toEqual(info)
    await registration.unregister()
    expect(await findByPort(54321, { tmpDir })).toBeNull()
  })

  it('findByPort ignores an entry of a dead pid without deleting it', async () => {
    const tmpDir = await dirs.create('reg-stale')
    const registration = await registerByPort(1, serverInfo({ pid: await deadPid() }), { tmpDir })
    expect(await findByPort(1, { tmpDir })).toBeNull()
    expect((await stat(registration.file)).isFile()).toBe(true)
  })

  it('findByPort returns null without a registry directory', async () => {
    const tmpDir = await dirs.create('reg-none')
    expect(await findByPort(1, { tmpDir })).toBeNull()
  })

  it.skipIf(process.platform === 'win32')('refuses a registry directory with group or other access', async () => {
    const tmpDir = await dirs.create('reg-mode')
    await mkdir(join(tmpDir, 'sidegres'), { mode: 0o700 })
    await chmod(join(tmpDir, 'sidegres'), 0o755)
    await expect(registerByPort(1, serverInfo(), { tmpDir })).rejects.toMatchObject({ code: 'REGISTRY_UNSAFE' })
    await expect(findByPort(1, { tmpDir })).rejects.toMatchObject({ code: 'REGISTRY_UNSAFE' })
  })

  it.skipIf(process.platform === 'win32')('refuses a symlinked registry directory', async () => {
    const tmpDir = await dirs.create('reg-link')
    await mkdir(join(tmpDir, 'elsewhere'), { mode: 0o700 })
    await symlink(join(tmpDir, 'elsewhere'), join(tmpDir, 'sidegres'))
    await expect(registerByPort(1, serverInfo(), { tmpDir })).rejects.toMatchObject({ code: 'REGISTRY_UNSAFE' })
    await expect(findByPort(1, { tmpDir })).rejects.toMatchObject({ code: 'REGISTRY_UNSAFE' })
  })

  it.skipIf(process.platform === 'win32')('refuses a registry directory of another user', async () => {
    const tmpDir = await dirs.create('reg-uid')
    const uid = process.getuid?.() ?? 0
    await registerByPort(1, serverInfo(), { tmpDir })
    await expect(findByPort(1, { tmpDir, uid: uid + 1 })).rejects.toMatchObject({ code: 'REGISTRY_UNSAFE' })
    await expect(registerByPort(1, serverInfo(), { tmpDir, uid: uid + 1 })).rejects.toMatchObject({ code: 'REGISTRY_UNSAFE' })
  })

  it.skipIf(process.platform === 'win32')('ignores an entry that is a symlink', async () => {
    const tmpDir = await dirs.create('reg-file-link')
    const registration = await registerByPort(1, serverInfo(), { tmpDir })
    await symlink(registration.file, registryPath(2, tmpDir))
    expect(await findByPort(2, { tmpDir })).toBeNull()
    expect(await findByPort(1, { tmpDir })).not.toBeNull()
  })

  it('skips ownership checks on Windows', async () => {
    const tmpDir = await dirs.create('reg-win')
    await registerByPort(1, serverInfo(), { tmpDir })
    expect(await findByPort(1, { tmpDir, platform: 'win32', uid: 999_999 })).not.toBeNull()
  })

  it('unregister leaves an entry written by another process', async () => {
    const tmpDir = await dirs.create('reg-other')
    const registration = await registerByPort(2, serverInfo(), { tmpDir })
    const other = serverInfo({ pid: process.pid + 100_000 })
    await writeFile(registryPath(2, tmpDir), JSON.stringify(other))
    await registration.unregister()
    expect(JSON.parse(await readFile(registryPath(2, tmpDir), 'utf8'))).toEqual(other)
  })
})

describe('home: control socket path', () => {
  it('uses 12 hex chars of sha256(homeDir) inside the private <tmpdir>/sidegres', () => {
    const path = controlSocketPath('/work/.sidegres', { platform: 'linux', tmpDir: '/tmp' })
    expect(path).toMatch(/^\/tmp\/sidegres\/[0-9a-f]{12}\.sock$/)
    expect(controlSocketPath('/work/.sidegres', { platform: 'linux', tmpDir: '/tmp' })).toBe(path)
    expect(controlSocketPath('/other/.sidegres', { platform: 'linux', tmpDir: '/tmp' })).not.toBe(path)
  })

  it('uses a named pipe on Windows', () => {
    expect(controlSocketPath('C:/work/.sidegres', { platform: 'win32' })).toMatch(/^\\\\\.\\pipe\\sidegres-[0-9a-f]{12}$/)
  })
})

describe('home: temp home for memory mode', () => {
  it('creates and removes <tmpdir>/sidegres-<id>', async () => {
    const tmpDir = await dirs.create('temp-home')
    const homeDir = tempHomePath(tmpDir, 'abc')
    expect(homeDir).toBe(join(tmpDir, 'sidegres-abc'))
    await createTempHome(homeDir)
    expect((await stat(homeDir)).isDirectory()).toBe(true)
    expect(await removeTempHome(homeDir, tmpDir)).toBe(true)
    await expect(stat(homeDir)).rejects.toThrow()
  })

  it('refuses to remove anything else', async () => {
    const tmpDir = await dirs.create('temp-refuse')
    const other = join(tmpDir, 'project')
    await createTempHome(other)
    expect(await removeTempHome(other, tmpDir)).toBe(false)
    expect(await removeTempHome(join(tmpDir, 'nested', 'sidegres-x'), tmpDir)).toBe(false)
    expect((await stat(other)).isDirectory()).toBe(true)
  })
})
