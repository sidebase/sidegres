import process from 'node:process'
import { silentLogger } from '../../src/logger.ts'
import { withTempInstance } from '../../src/transfer/index.ts'
import { dumpInWorker } from '../../src/transfer/sql/dumpWorkerClient.ts'

/** Runs `argv[2]` SQL dumps of a small database in this process and prints its RSS in bytes after each, as JSON. */
async function main(runs: number) {
  const archive = await withTempInstance({}, async ({ pglite }) => {
    await pglite.exec(`CREATE TABLE t (id int PRIMARY KEY, f text); INSERT INTO t SELECT g, repeat('x', 84) FROM generate_series(1, 20000) g`)
    return (await pglite.dumpDataDir('gzip')).arrayBuffer()
  })
  const context = {
    signal: new AbortController().signal,
    progress: () => {},
    checkAborted: () => {},
    elapsedMs: () => 0,
  }
  const rss: number[] = []
  for (let i = 0; i < runs; i++) {
    await dumpInWorker({
      archive: archive.slice(0),
      extensions: [],
      args: ['--inserts'],
      stripPolicy: false,
    }, context, silentLogger)
    rss.push(process.memoryUsage().rss)
  }
  process.stdout.write(JSON.stringify(rss))
}

void main(Number(process.argv[2]))
