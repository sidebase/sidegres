import { writeFile } from 'node:fs/promises'
import process from 'node:process'
import { createInterface } from 'node:readline'
import { join } from 'pathe'
import { SeedCache } from '../../src/seed/cache.ts'

/** Prints `ready`; on `go` publishes `acme/app-testdata@v1` and prints the published directory as JSON. `kill`: SIGKILL mid-fill. */
async function main(root: string, mode: string | undefined) {
  const lines = createInterface({ input: process.stdin })
  process.stdout.write('ready\n')
  for await (const line of lines) {
    if (line !== 'go')
      continue
    const cache = new SeedCache({ root, env: {} })
    const hit = await cache.publish('acme/app-testdata', 'v1', async (dir) => {
      await writeFile(join(dir, 'manifest.json'), JSON.stringify({ pid: process.pid }))
      if (mode === 'kill')
        process.kill(process.pid, 'SIGKILL')
      await writeFile(join(dir, 'data.sql'), 'x'.repeat(64 * 1024))
    })
    process.stdout.write(`${JSON.stringify({ dir: hit.dir, bytes: hit.entry.bytes })}\n`)
    lines.close()
  }
}

const [root, mode] = process.argv.slice(2)
if (root === undefined) {
  process.stderr.write('usage: seedCacheChild <root>\n')
  process.exit(2)
}
main(root, mode).catch((error: unknown) => {
  process.stderr.write(`${String(error)}\n`)
  process.exit(1)
})
