import net from 'node:net'
import { SidegresError } from '../errors.ts'

function bindAndClose(host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen({ port, host, exclusive: true }, () => {
      server.off('error', reject)
      server.close(() => resolve())
    })
  })
}

/**
 * Fails like `createWireServer` would, before slow startup work: `PORT_IN_USE` when the first host cannot bind.
 * Later hosts may fail (e.g. no IPv6); the listener only warns about them. Port 0 is never busy.
 */
export async function probePort(port: number, hosts: readonly string[]): Promise<void> {
  if (port === 0)
    return
  let bound = false
  for (const host of hosts) {
    try {
      await bindAndClose(host, port)
      bound = true
    }
    catch (error) {
      if (!bound) {
        throw new SidegresError('PORT_IN_USE', `Cannot listen on ${host}:${port}: ${error instanceof Error
          ? error.message
          : String(error)}`, { cause: error })
      }
    }
  }
}
