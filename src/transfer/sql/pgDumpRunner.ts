import type { PGlite } from '@electric-sql/pglite'
import { pgDump } from '@electric-sql/pglite-tools/pg_dump'
import { SidegresError } from '../../errors.ts'
import { framePGliteForDump } from './messageFramer.mjs'

export { framePGliteForDump, MessageFramer } from './messageFramer.mjs'

function assertDrained(framer: { pendingBytes: number }, cause?: unknown) {
  if (framer.pendingBytes > 0) {
    throw new SidegresError('INTERNAL_ERROR', `pg_dump waited for a response while ${framer.pendingBytes} bytes of a partial protocol message were still buffered`, { cause })
  }
}

export async function runPgDump(pglite: PGlite, args: string[]) {
  const { pg, framer } = framePGliteForDump(pglite)
  let file: File
  try {
    file = await pgDump({ pg, args })
  }
  catch (error) {
    assertDrained(framer, error)
    throw error
  }
  assertDrained(framer)
  return file
}
