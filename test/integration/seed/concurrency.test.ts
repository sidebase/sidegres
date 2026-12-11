import type { ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { spawn } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import process from 'node:process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'
import { afterAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { SeedCache, seedSourceDirName, seedVersionDirName } from '../../../src/seed/cache.ts'
import { tempDirs } from '../home/helpers.ts'

const CHILD = fileURLToPath(new URL('../../helpers/seedCacheChild.ts', import.meta.url))
const SOURCE = 'acme/app-testdata'
const resultSchema = z.object({
  dir: z.string(),
  bytes: z.number(),
})
const manifestSchema = z.object({
  pid: z.number(),
})

type Child = ChildProcessByStdio<Writable, Readable, null>

const dirs = tempDirs('seed-cache-concurrency')
afterAll(dirs.cleanup)

function lineReader(child: Child) {
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  return async () => {
    const next = await lines.next()
    if (next.done === true)
      throw new Error(`child ${child.pid} exited early`)
    return next.value
  }
}

describe('seed cache concurrency', () => {
  it('two processes publishing the same tag end with one entry', async () => {
    for (let round = 0; round < 3; round++) {
      const root = await dirs.create('race')
      const children: Child[] = [0, 1].map(() => spawn(process.execPath, [CHILD, root], {
        stdio: ['pipe', 'pipe', 'inherit'],
      }))
      const readers = children.map(lineReader)
      try {
        expect(await Promise.all(readers.map(read => read()))).toEqual(['ready', 'ready'])
        const pending = readers.map(read => read())
        for (const child of children)
          child.stdin.write('go\n')
        const results = (await Promise.all(pending)).map(line => resultSchema.parse(JSON.parse(line)))
        const expected = join(root, seedSourceDirName(SOURCE), seedVersionDirName('v1'))
        expect(results.map(result => result.dir)).toEqual([expected, expected])

        const winner = manifestSchema.parse(JSON.parse(await readFile(join(expected, 'manifest.json'), 'utf8')))
        expect(children.map(child => child.pid)).toContain(winner.pid)
        expect(await readdir(join(root, seedSourceDirName(SOURCE)))).toEqual([
          '.source.json',
          seedVersionDirName('v1'),
        ])
        expect((await readdir(root)).sort()).toEqual([
          seedSourceDirName(SOURCE),
          'index.json',
        ].sort())
        const entries = await new SeedCache({ root, env: {} }).entries()
        expect(entries).toHaveLength(1)
        expect(entries[0]).toMatchObject({ sourceId: SOURCE, version: 'v1' })
      }
      finally {
        await Promise.all(children.map(child => new Promise((resolve) => {
          if (child.exitCode !== null) {
            resolve(null)
            return
          }
          child.once('exit', resolve)
          child.stdin.end()
        })))
      }
    }
  }, 60_000)

  it('a download killed mid-fill leaves a .partial dir that eviction removes after 1 h', async () => {
    const root = await dirs.create('killed')
    const child = spawn(process.execPath, [CHILD, root, 'kill'], {
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    const read = lineReader(child)
    expect(await read()).toBe('ready')
    const exited = new Promise<NodeJS.Signals | null>(resolve => child.once('exit', (_code, signal) => resolve(signal)))
    child.stdin.write('go\n')
    expect(await exited).toBe('SIGKILL')
    const sourceDir = join(root, seedSourceDirName(SOURCE))
    const partials = async () => (await readdir(sourceDir)).filter(name => name.includes('.partial-'))
    expect(await partials()).toHaveLength(1)

    await new SeedCache({ root, env: {} }).evict()
    expect(await partials()).toHaveLength(1)
    const later = Date.now() + 61 * 60 * 1000
    await new SeedCache({
      root,
      env: {},
      now: () => later,
    }).evict()
    expect(await partials()).toEqual([])
  }, 60_000)
})
