import { Buffer } from 'node:buffer'
import { createReadStream } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { join } from 'pathe'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { readArchiveMajor } from '../../../src/transfer/archive/readArchiveMajor.ts'
import { tempDirs } from '../../integration/home/helpers.ts'

vi.mock(import('node:fs'), async (importOriginal) => {
  const fs = await importOriginal()
  return {
    ...fs,
    createReadStream: vi.fn(fs.createReadStream),
  }
})

const dirs = tempDirs('archive-reader')
afterAll(() => dirs.cleanup())

describe('readArchiveMajor', () => {
  it('closes the source without reading past the archive prefix', async () => {
    const file = join(await dirs.create('read'), 'archive.tgz')
    const tar = Buffer.alloc(256 * 1024)
    tar.write('PG_VERSION')
    tar.write('00000000003\0', 124)
    tar.write('18\n', 512)
    const archive = gzipSync(tar, { level: 0 })
    await writeFile(file, archive)

    await expect(readArchiveMajor(file)).resolves.toBe('18')
    const source = vi.mocked(createReadStream).mock.results.at(-1)?.value
    expect(source?.closed).toBe(true)
    expect(source?.bytesRead).toBeLessThan(archive.length)
  })
})
