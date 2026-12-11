import { Buffer } from 'node:buffer'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterAll, describe, expect, it } from 'vitest'
import { ScriptSource } from '../../../src/transfer/sql/scriptEncoding.ts'

const dir = await mkdtemp(join(tmpdir(), 'script-encoding-'))
afterAll(() => rm(dir, { recursive: true, force: true }))

async function decode(name: string, bytes: Buffer, encoding: string) {
  const file = join(dir, name)
  await writeFile(file, bytes)
  const source = new ScriptSource(file)
  source.setEncoding(encoding)
  let text = ''
  for await (const part of source.text()) {
    text += part
  }
  return text
}

describe('scriptSource', () => {
  it('decodes LATIN5 as ISO-8859-9: C1 controls stay controls, six letters differ from LATIN1', async () => {
    const c1 = Array.from({ length: 0x20 }, (_, index) => 0x80 + index)
    const bytes = Buffer.from([
      ...c1,
      0xD0,
      0xDD,
      0xDE,
      0xF0,
      0xFD,
      0xFE,
      0xE9,
    ])
    const expected = `${String.fromCharCode(...c1)}ĞİŞğışé`
    expect(await decode('latin5.sql', bytes, 'LATIN5')).toBe(expected)
    expect(await decode('iso88599.sql', bytes, 'ISO_8859_9')).toBe(expected)
  })

  it('fails with IMPORT_FAILED on bytes that are invalid in a non-UTF8 encoding', async () => {
    await expect(decode('bad-sjis.sql', Buffer.from([0x41, 0x81, 0x20, 0x0A]), 'SJIS')).rejects.toMatchObject({
      code: 'IMPORT_FAILED',
      message: expect.stringContaining('not valid shift_jis'),
    })
  })

  it('cuts lines only near the word "names" when no SET starts there', async () => {
    const file = join(dir, 'surnames.sql')
    const lines = 300_000
    await writeFile(file, `COPY people (v) FROM stdin;\nfirst names\n${'ab\n'.repeat(lines)}`)
    const source = new ScriptSource(file)
    let parts = 0
    let text = ''
    for await (const part of source.text()) {
      parts++
      text += part
    }
    expect(text.length).toBe(40 + 3 * lines)
    // Line by line only in the chunks whose probe window holds the word, not in the whole COPY block.
    expect(parts).toBeLessThan(lines / 5)
  })
})
