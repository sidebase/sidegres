// Staged into the upgrade install directory: imports the old PGlite and pglite-tools installed there.
// Usage: node dumpWithWasm.mjs <dataDir> <outputFile>. Prints the source inventory as JSON.
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { PGlite } from '@electric-sql/pglite'
import { pgDump } from '@electric-sql/pglite-tools/pg_dump'
import { framePGliteForDump } from './messageFramer.mjs'
import { tableInventory } from './tableInventory.mjs'

const DUMP_ARGS = [
  '--inserts',
  '--rows-per-insert=500',
  '--no-owner',
  '--no-privileges',
]
async function main() {
  const [dataDir, outputFile] = process.argv.slice(2)
  if (!dataDir || !outputFile) {
    throw new Error('usage: node dumpWithWasm.mjs <dataDir> <outputFile>')
  }
  // PGlite would initialise a missing directory and dump an empty database.
  await readFile(join(dataDir, 'PG_VERSION'), 'utf8')
  const pg = await PGlite.create({ dataDir })
  try {
    const result = await tableInventory(pg)
    const { pg: framed, framer } = framePGliteForDump(pg)
    const file = await pgDump({ pg: framed, args: DUMP_ARGS })
    if (framer.pendingBytes > 0) {
      throw new Error(`pg_dump finished with ${framer.pendingBytes} bytes of a partial protocol message still buffered`)
    }
    await writeFile(outputFile, new Uint8Array(await file.arrayBuffer()), { flag: 'wx', mode: 0o600 })
    process.stdout.write(`${JSON.stringify(result)}\n`)
  }
  finally {
    await pg.close()
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error
    ? error.stack ?? error.message
    : String(error)}\n`)
  process.exitCode = 1
})
