import process from 'node:process'
import { join } from 'pathe'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { callControl } from '../../../src/control/index.ts'
import { SidegresError } from '../../../src/errors.ts'
import { readServerInfo, registryDir } from '../../../src/home/index.ts'
import { createServer } from '../../../src/index.ts'
import { tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('control-server')

afterAll(dirs.cleanup)

async function rejection(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (caught: unknown) => caught)
  if (!(error instanceof SidegresError)) {
    throw new Error(`expected SidegresError, got ${String(error)}`)
  }
  return error
}

describe('control channel in createServer', () => {
  it('records the socket in server.json and answers status', async () => {
    const dir = join(await dirs.create('srv'), 'h')
    const server = await createServer({
      port: 0,
      hosts: ['127.0.0.1'],
      dir,
    })
    try {
      const info = await readServerInfo(dir)
      expect(info?.controlSocket?.startsWith(`${registryDir()}/`)).toBe(true)
      const status = await callControl(info?.controlSocket ?? '', 'status')
      expect(status).toMatchObject({
        running: true,
        server: { port: server.port, pid: process.pid, mode: 'server' },
        url: server.url,
        connections: [],
        lock: { owner: null },
      })
    }
    finally {
      await server.close()
    }
  })

  it('shuts down through the control channel', async () => {
    const dir = join(await dirs.create('stop'), 'h')
    const server = await createServer({
      port: 0,
      hosts: ['127.0.0.1'],
      dir,
    })
    const path = (await readServerInfo(dir))?.controlSocket ?? ''
    expect(await callControl(path, 'shutdown')).toEqual({ stopping: true })
    await vi.waitFor(async () => expect(await readServerInfo(dir)).toBeNull())
    await server.close()
    expect(await rejection(callControl(path, 'status'))).toMatchObject({ code: 'NOT_RUNNING' })
  })

  it('hands a shutdown request to onShutdownRequest', async () => {
    const onShutdownRequest = vi.fn()
    const server = await createServer({
      port: 0,
      hosts: ['127.0.0.1'],
      dataDir: 'memory://',
      onShutdownRequest,
    })
    try {
      const info = await readServerInfo(server.homeDir)
      await callControl(info?.controlSocket ?? '', 'shutdown')
      expect(await callControl(info?.controlSocket ?? '', 'shutdown')).toEqual({ stopping: true })
      await vi.waitFor(() => expect(onShutdownRequest).toHaveBeenCalled())
      await new Promise(resolve => setImmediate(resolve))
      expect(onShutdownRequest).toHaveBeenCalledOnce()
      expect(await callControl(info?.controlSocket ?? '', 'status')).toMatchObject({
        server: { port: server.port },
      })
    }
    finally {
      await server.close()
    }
  })
})
