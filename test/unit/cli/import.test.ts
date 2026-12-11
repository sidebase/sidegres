import type { TransferIo } from '../../../src/cli/transfer.ts'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chooseMode } from '../../../src/cli/commands/import.ts'

const dir = fileURLToPath(new URL(`../../.tmp/cli-import-${process.pid}`, import.meta.url))
const delta = join(dir, 'delta.sql')
const plain = join(dir, 'plain.sql')

function io(answer?: string): TransferIo {
  return {
    stdout: {
      write: () => true,
    },
    stderr: {
      write: () => true,
    },
    interactive: answer !== undefined,
    ask: async () => answer ?? '',
    cwd: dir,
    setExitCode: () => {},
    onInterrupt: () => () => {},
    exit: () => {},
  }
}

beforeAll(async () => {
  await mkdir(dir, { recursive: true })
  await writeFile(delta, '-- sidegres delta v1\nBEGIN;\nCOMMIT;\n')
  await writeFile(plain, 'SELECT 1;\n')
})

afterAll(() => rm(dir, { recursive: true, force: true }))

describe('import mode', () => {
  it('merges a delta file without asking', async () => {
    await expect(chooseMode({}, delta, io())).resolves.toBe('merge')
  })

  it('keeps an explicit --replace for a delta so the service can refuse it', async () => {
    await expect(chooseMode({ replace: true }, delta, io())).resolves.toBe('replace')
  })

  it('still needs a mode for a plain SQL file', async () => {
    await expect(chooseMode({}, plain, io())).rejects.toMatchObject({ code: 'USAGE' })
    await expect(chooseMode({}, plain, io('m'))).resolves.toBe('merge')
  })
})
