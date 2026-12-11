import process from 'node:process'
import { createInterface } from 'node:readline'
import { SidegresError } from '../../src/errors.ts'
import { acquireHome } from '../../src/home/index.ts'

/** Prints `ready`, acquires the home on `go`, prints `acquired` or the error code, releases when stdin ends. */
async function main(homeDir: string) {
  const lines = createInterface({ input: process.stdin })
  process.stdout.write('ready\n')
  for await (const line of lines) {
    if (line !== 'go') {
      continue
    }
    try {
      const lock = await acquireHome(homeDir, {
        pid: process.pid,
        mode: 'server',
        port: null,
        hosts: [],
        controlSocket: null,
        startedAt: new Date().toISOString(),
        toolVersion: '0.0.0',
        pgMajor: '18',
      })
      process.stdout.write('acquired\n')
      lines.once('close', () => {
        lock.release().then(() => process.exit(0), () => process.exit(1))
      })
    }
    catch (error) {
      process.stdout.write(`${error instanceof SidegresError
        ? error.code
        : String(error)}\n`)
      process.exit(0)
    }
  }
}

const homeDir = process.argv[2]
if (homeDir === undefined) {
  process.stderr.write('usage: homeChild.ts <homeDir>\n')
  process.exit(2)
}
main(homeDir).catch((error: unknown) => {
  process.stderr.write(`${String(error)}\n`)
  process.exit(1)
})
