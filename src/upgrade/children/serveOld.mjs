// Serves an old data directory with the PGlite installed next to this (staged) file, on loopback, for `pg_dump`.
// Args: <package entry> <data dir>. Prints the port and source inventory, then waits for stdin to close.
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { tableInventory } from './tableInventory.mjs'

const [entry, dataDir] = process.argv.slice(2)
if (!entry || !dataDir) {
  process.stderr.write('usage: serveOld.mjs <package entry> <data dir>\n')
  process.exit(2)
}

function writeError(error) {
  process.stderr.write(`${error instanceof Error
    ? error.message
    : String(error)}\n`)
}

async function main() {
  const { createServer } = await import(pathToFileURL(entry).href)
  let inventory
  const server = await createServer({
    port: 0,
    hosts: ['127.0.0.1'],
    // The parent holds the upgrade lease and owns the private copy.
    dataDir: 'memory://',
    prisma: { shadowDatabase: false },
    logger: {
      debug() {},
      info() {},
      warn(...args) {
        process.stderr.write(`${args.join(' ')}\n`)
      },
      error(...args) {
        process.stderr.write(`${args.join(' ')}\n`)
      },
    },
    async pglite() {
      const pglite = new PGlite({ dataDir })
      try {
        await pglite.waitReady
        inventory = await tableInventory(pglite)
        return pglite
      }
      catch (error) {
        await pglite.close()
        throw error
      }
    },
  })

  let stopping = false
  async function stop() {
    if (stopping) {
      return
    }
    stopping = true
    try {
      await server.close()
      process.exit(0)
    }
    catch (error) {
      writeError(error)
      process.exit(1)
    }
  }

  process.stdin.on('end', stop)
  process.stdin.on('error', stop)
  process.stdin.resume()
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  process.stdout.write(`${JSON.stringify({ port: server.port, inventory })}\n`)
}

main().catch((error) => {
  writeError(error)
  process.exit(1)
})
