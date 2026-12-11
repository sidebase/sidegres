import type { Readable } from 'node:stream'
import { Buffer } from 'node:buffer'
import { createReadStream } from 'node:fs'
import { createGunzip } from 'node:zlib'

const BLOCK = 512
/** `PG_VERSION` holds a major and a newline; anything larger is not a data directory archive. */
const MAX_PG_VERSION_BYTES = 64
const ROOT_PG_VERSION = new Set(['PG_VERSION', './PG_VERSION', '/PG_VERSION'])
const PG_CONTROL = new Set(['global/pg_control', './global/pg_control', '/global/pg_control'])

function field(header: Uint8Array, start: number, length: number) {
  const bytes = header.subarray(start, start + length)
  const end = bytes.indexOf(0)
  return Buffer.from(end === -1
    ? bytes
    : bytes.subarray(0, end)).toString('utf8')
}

async function* buffers(stream: Readable): AsyncGenerator<Buffer> {
  for await (const chunk of stream) {
    if (Buffer.isBuffer(chunk)) {
      yield chunk
    }
  }
}

function entryName(header: Uint8Array) {
  const name = field(header, 0, 100)
  const prefix = field(header, 345, 155)
  return prefix === ''
    ? name
    : `${prefix}/${name}`
}

/**
 * Postgres major from the root `PG_VERSION` of a `.tgz` data-directory archive, streamed without extracting.
 * `null` if the archive has none.
 */
export async function readArchiveMajor(file: string): Promise<string | null> {
  return (await readArchiveInfo(file)).major
}

/** For a matching major, also verify the archive contains the required control file. */
export async function readArchiveInfo(file: string, expectedMajor?: string) {
  const source = createReadStream(file)
  const stream = createGunzip()
  const closed = new Promise<void>(resolve => source.once('close', resolve))
  source.once('error', error => stream.destroy(error))
  let pending: Buffer = Buffer.alloc(0)
  /** Bytes of the current entry still to skip, including padding. */
  let skip = 0
  /** Size of the root PG_VERSION when its content is next. */
  let wanted: number | null = null
  let major: string | null = null
  let hasControlFile = false
  try {
    for await (const chunk of buffers(source.pipe(stream))) {
      pending = pending.length === 0
        ? chunk
        : Buffer.concat([pending, chunk])
      while (true) {
        if (skip > 0) {
          const dropped = Math.min(skip, pending.length)
          pending = pending.subarray(dropped)
          skip -= dropped
          if (skip > 0) {
            break
          }
        }
        if (wanted !== null) {
          if (pending.length < wanted) {
            break
          }
          major = pending.subarray(0, wanted).toString('utf8').trim() || null
          if (major === null || major !== expectedMajor || hasControlFile) {
            return { major, hasControlFile }
          }
          skip = Math.ceil(wanted / BLOCK) * BLOCK
          wanted = null
          continue
        }
        if (pending.length < BLOCK) {
          break
        }
        const header = pending.subarray(0, BLOCK)
        if (header.every(byte => byte === 0)) {
          return { major, hasControlFile }
        }
        pending = pending.subarray(BLOCK)
        const size = Number.parseInt(field(header, 124, 12).trim() || '0', 8)
        if (!Number.isFinite(size) || size < 0) {
          return { major, hasControlFile }
        }
        const name = entryName(header)
        if (major === null && ROOT_PG_VERSION.has(name)) {
          if (size > MAX_PG_VERSION_BYTES) {
            return { major, hasControlFile }
          }
          wanted = size
        }
        else {
          if (PG_CONTROL.has(name) && size > 0 && (header[156] === 0 || header[156] === 48)) {
            hasControlFile = true
            if (major !== null) {
              return { major, hasControlFile }
            }
          }
          skip = Math.ceil(size / BLOCK) * BLOCK
        }
      }
    }
    return { major, hasControlFile }
  }
  finally {
    source.destroy()
    stream.destroy()
    await closed
  }
}
