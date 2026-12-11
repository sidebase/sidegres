import { once } from 'node:events'
import net from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { reportAcceptErrors } from '../../../src/acceptErrors.ts'

describe('reportAcceptErrors', () => {
  let server: net.Server | undefined

  afterEach(async () => {
    if (server?.listening) {
      server.close()
      await once(server, 'close')
    }
  })

  it('reports an accept error and keeps accepting connections', async () => {
    const accepted = vi.fn((socket: net.Socket) => socket.end())
    server = net.createServer(accepted)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const report = vi.fn()
    reportAcceptErrors(server, report)

    expect(() => server?.emit('error', Object.assign(new Error('accept EMFILE'), { code: 'EMFILE' }))).not.toThrow()
    expect(report).toHaveBeenCalledWith('accept EMFILE')

    const address = server.address()
    const port = typeof address === 'object' && address
      ? address.port
      : 0
    const client = net.connect(port, '127.0.0.1')
    await once(client, 'close')
    expect(accepted).toHaveBeenCalledOnce()
  })

  it('without it, the same error is thrown', () => {
    expect(() => net.createServer().emit('error', new Error('accept EMFILE'))).toThrow('accept EMFILE')
  })
})
