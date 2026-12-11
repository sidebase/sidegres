import type { OnlineServer } from '../../../src/cli/runner.ts'
import { describe, expect, it, vi } from 'vitest'
import { stopServer } from '../../../src/cli/commands/stop.ts'
import { SidegresError } from '../../../src/errors.ts'

function server(call: OnlineServer['call'], isClosed: OnlineServer['isClosed']): OnlineServer {
  return {
    info: {
      pid: 99,
      mode: 'server',
      port: 1,
      hosts: [],
      controlSocket: '/s',
      startedAt: new Date(0).toISOString(),
      toolVersion: '0',
      pgMajor: '18',
      instanceId: 'b63ebc2e-4aed-4b56-8310-ea410ce219f0',
      homeDir: '/home',
      dataDir: '/home/data',
    },
    call,
    isClosed,
  }
}

function fakeTime() {
  let time = 0
  return {
    now: () => time,
    wait: async (ms: number) => {
      time += ms
    },
  }
}

describe('stopServer', () => {
  it('sends shutdown and waits until this instance finishes cleanup', async () => {
    const call = vi.fn(async () => ({ stopping: true }))
    let checks = 0
    const result = await stopServer(server(call, async () => ++checks >= 3), 1000, fakeTime())
    expect(result).toEqual({ pid: 99 })
    expect(call).toHaveBeenCalledWith('shutdown', null, { timeoutMs: 1000 })
    expect(checks).toBe(3)
  })

  it('throws STOP_TIMEOUT when cleanup outlives the timeout', async () => {
    const error = await stopServer(server(async () => ({ stopping: true }), async () => false), 200, fakeTime()).catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      code: 'STOP_TIMEOUT',
      details: { pid: 99, timeoutMs: 200 },
    })
  })

  it('maps an unanswered shutdown to STOP_TIMEOUT', async () => {
    const error = await stopServer(server(async () => {
      throw new SidegresError('CONTROL_TIMEOUT', 'no answer')
    }, async () => false), 200, fakeTime()).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'STOP_TIMEOUT' })
  })

  it('accepts a connection closed by the exiting server', async () => {
    const result = await stopServer(server(async () => {
      throw new SidegresError('NOT_RUNNING', 'closed')
    }, async () => true), 200, fakeTime())
    expect(result).toEqual({ pid: 99 })
  })
})
