// Plain JS so the upgrade child can import it after staging (it cannot load TypeScript).
import { Buffer } from 'node:buffer'

const SSL_REQUEST_CODE = 80877103
const GSSENC_REQUEST_CODE = 80877104
const PROTOCOL_MAJOR = 3
const UNTYPED_HEADER_BYTES = 8
const TYPED_HEADER_BYTES = 5

/**
 * Splits the frontend byte stream into complete protocol messages.
 * Startup, SSLRequest and GSSENCRequest are untyped (`int32 length, int32 code`); everything after the startup message is typed.
 */
export class MessageFramer {
  #pending = new Uint8Array(0)
  #started = false

  get pendingBytes() {
    return this.#pending.byteLength
  }

  push(bytes) {
    const buffer = this.#pending.byteLength === 0
      ? bytes
      : Buffer.concat([this.#pending, bytes])
    const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    let offset = 0
    while (true) {
      const frame = this.#nextFrame(view, offset)
      if (frame === null || offset + frame.size > buffer.byteLength) {
        break
      }
      offset += frame.size
      this.#started ||= frame.startup
    }
    // `Buffer#slice` would be a view; this always copies.
    this.#pending = new Uint8Array(buffer.subarray(offset))
    return offset === 0
      ? null
      : buffer.subarray(0, offset)
  }

  #nextFrame(view, offset) {
    const available = view.byteLength - offset
    if (this.#started) {
      if (available < TYPED_HEADER_BYTES) {
        return null
      }
      const length = view.getInt32(offset + 1)
      if (length < 4) {
        throw new Error(`pg_dump sent a protocol message with an invalid length ${length}`)
      }
      return { size: 1 + length, startup: false }
    }
    if (available < UNTYPED_HEADER_BYTES) {
      return null
    }
    const length = view.getInt32(offset)
    const code = view.getInt32(offset + 4)
    if ((code === SSL_REQUEST_CODE || code === GSSENC_REQUEST_CODE) && length === UNTYPED_HEADER_BYTES) {
      return { size: length, startup: false }
    }
    if (code >>> 16 === PROTOCOL_MAJOR && length >= UNTYPED_HEADER_BYTES) {
      return { size: length, startup: true }
    }
    throw new Error(`pg_dump sent an unknown startup message (length ${length}, code ${code})`)
  }
}

/**
 * pglite-tools forwards each libpq write as one message. libpq flushes long messages in 8 KiB pieces, so a query over
 * 8 KiB arrives split and PGlite spins on the bogus remainder. This proxy forwards only complete messages. It covers
 * `execProtocolRawStream` (pglite-tools 0.4) and `execProtocolRawSync` (0.3), and merges streamed chunks into one.
 */
export function framePGliteForDump(pglite) {
  const framer = new MessageFramer()
  function execProtocolRawStream(message, options) {
    const complete = framer.push(message)
    if (complete === null) {
      return Promise.resolve()
    }
    const chunks = []
    // PGlite runs the protocol synchronously and passes views into wasm memory, hence the copy.
    const done = pglite.execProtocolRawStream(complete, {
      ...options,
      onRawData: chunk => chunks.push(Buffer.from(chunk)),
    })
    if (chunks.length === 1) {
      options.onRawData(chunks[0])
    }
    else if (chunks.length > 1) {
      options.onRawData(Buffer.concat(chunks))
    }
    return done
  }
  function execProtocolRawSync(message) {
    const complete = framer.push(message)
    return complete === null
      ? new Uint8Array(0)
      : pglite.execProtocolRawSync(complete)
  }
  const overrides = { execProtocolRawStream, execProtocolRawSync }
  const pg = new Proxy(pglite, {
    get(target, key) {
      if (Object.hasOwn(overrides, key)) {
        return overrides[key]
      }
      const value = Reflect.get(target, key, target)
      return typeof value === 'function'
        ? value.bind(target)
        : value
    },
  })
  return { pg, framer }
}
