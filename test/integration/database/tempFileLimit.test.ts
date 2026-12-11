import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createPGlite, Database, DISK_TEMP_FILE_LIMIT, MEMORY_TEMP_FILE_LIMIT } from '../../../src/database/index.ts'
import { silentLogger } from '../../../src/logger.ts'

const opened: Array<{ close: () => Promise<void> }> = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map(entry => entry.close()))
})

async function setting(instance: Awaited<ReturnType<typeof createPGlite>>) {
  const { rows } = await instance.pglite.query<{ temp_file_limit: string }>('show temp_file_limit')
  return rows[0]?.temp_file_limit
}

describe('temp_file_limit', () => {
  it('is finite in memory and on disk, and survives RESET ALL', async () => {
    const memory = await createPGlite()
    opened.push(memory.pglite)
    expect(await setting(memory)).toBe(MEMORY_TEMP_FILE_LIMIT)
    await memory.pglite.exec('RESET ALL')
    expect(await setting(memory)).toBe(MEMORY_TEMP_FILE_LIMIT)
    const dir = await mkdtemp(join(tmpdir(), 'sidegres-temp-limit-'))
    opened.push({
      close: () => rm(dir, { recursive: true, force: true }),
    })
    const disk = await createPGlite({ dataDir: dir })
    opened.unshift(disk.pglite)
    expect(await setting(disk)).toBe(DISK_TEMP_FILE_LIMIT)
  })

  // generate_series(1, 1e9) LIMIT 5 spilled until the process was OOM-killed.
  it('fails a spilling query with 53400 and keeps the engine usable', { timeout: 60_000 }, async () => {
    const instance = await createPGlite({ tempFileLimit: '1MB' })
    const database = new Database(instance, {
      options: { borrowAfterMs: 0, backgroundTasks: false },
      logger: silentLogger,
    })
    opened.push(database)
    const response = (await database.query('select * from generate_series(1, 1000000) limit 5')).toString('latin1')
    expect(response).toContain('C53400')
    expect((await database.query('select 1')).toString('latin1')).toContain('SELECT 1')
  })
})
