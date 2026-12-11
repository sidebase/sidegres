import { Buffer } from 'node:buffer'
import { CANCEL_REQUEST_CODE, GSSENC_REQUEST_CODE, MAX_LARGE_MESSAGE_LENGTH, MAX_STARTUP_PACKET_LENGTH, maxMessageLength, MESSAGE_HEADER_LENGTH, SSL_REQUEST_CODE } from './messages.ts'

/** Startup packets have no type byte: int32 length + int32 code. */
const STARTUP_HEADER_LENGTH = 8
const EMPTY = Buffer.alloc(0)
const COMPACT_ABOVE_BYTES = 1024 ** 2
/** Length, code, process id, secret key. */
const CANCEL_REQUEST_LENGTH = 16

export type Frame
  = | { kind: 'sslRequest' }
    | { kind: 'cancelRequest', processId: number, secretKey: Buffer }
    /** `protocolVersion`: major << 16 | minor. `protocolOptions`: `_pq_.` names, which are not settings. */
    | { kind: 'startup', protocolVersion: number, params: Record<string, string>, protocolOptions: string[] }
    | { kind: 'message', raw: Buffer }
    /** Not the Postgres protocol: the connection has to be dropped; after startup with FATAL 08P01 and `reason`. */
    | { kind: 'invalid', reason?: string }

function readStartupParams(packet: Buffer) {
  const params: Record<string, string> = {}
  const protocolOptions: string[] = []
  const parts = packet.subarray(STARTUP_HEADER_LENGTH).toString('utf8').split('\0')
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const key = parts[i]
    const value = parts[i + 1]
    if (key && value !== undefined) {
      if (key.startsWith('_pq_.')) {
        protocolOptions.push(key)
      }
      else {
        params[key] = value
      }
    }
  }
  return { params, protocolOptions }
}

/** Cuts the byte stream of one connection into startup packets and messages. */
export class FrameReader {
  private buffer: Buffer = EMPTY
  private bufferedBytes = 0
  private started = false

  /** Bytes buffered for a message that has not fully arrived yet. */
  get pendingBytes() {
    return this.bufferedBytes
  }

  private append(chunk: Buffer) {
    if (this.bufferedBytes === 0) {
      this.buffer = chunk
      this.bufferedBytes = chunk.length
      return
    }
    const needed = this.bufferedBytes + chunk.length
    if (needed > this.buffer.length) {
      const capacity = Math.max(needed, Math.min(this.buffer.length * 2, MAX_LARGE_MESSAGE_LENGTH + 1))
      const expanded = Buffer.allocUnsafe(capacity)
      this.buffer.copy(expanded, 0, 0, this.bufferedBytes)
      this.buffer = expanded
    }
    chunk.copy(this.buffer, this.bufferedBytes)
    this.bufferedBytes = needed
  }

  private consume(length: number) {
    const bytes = this.buffer.subarray(0, length)
    this.bufferedBytes -= length
    this.buffer = this.bufferedBytes === 0
      ? EMPTY
      : this.buffer.subarray(length)
    return bytes
  }

  private nextStartupPacket(): Frame | null {
    if (this.bufferedBytes < STARTUP_HEADER_LENGTH) {
      return null
    }
    const length = this.buffer.readInt32BE(0)
    if (length < STARTUP_HEADER_LENGTH || length > MAX_STARTUP_PACKET_LENGTH) {
      return { kind: 'invalid' }
    }
    if (this.bufferedBytes < length) {
      return null
    }
    const packet = this.consume(length)
    const code = packet.readInt32BE(4)
    if (code === SSL_REQUEST_CODE || code === GSSENC_REQUEST_CODE) {
      return { kind: 'sslRequest' }
    }
    if (code === CANCEL_REQUEST_CODE) {
      return packet.length === CANCEL_REQUEST_LENGTH
        ? {
            kind: 'cancelRequest',
            processId: packet.readInt32BE(8),
            secretKey: Buffer.from(packet.subarray(12, 16)),
          }
        : { kind: 'invalid' }
    }
    this.started = true
    return {
      kind: 'startup',
      protocolVersion: code,
      ...readStartupParams(packet),
    }
  }

  private nextMessage(): Frame | null {
    if (this.bufferedBytes < MESSAGE_HEADER_LENGTH) {
      return null
    }
    const type = String.fromCharCode(this.buffer[0] ?? 0)
    const max = maxMessageLength(type)
    if (max === null) {
      return { kind: 'invalid', reason: `invalid frontend message type ${this.buffer[0] ?? 0}` }
    }
    // The length does not include the type byte.
    const length = this.buffer.readInt32BE(1)
    if (length < 4 || length > max) {
      return { kind: 'invalid', reason: `invalid message length ${length} for message type "${type}"` }
    }
    if (this.bufferedBytes < length + 1) {
      return null
    }
    // Copy: the underlying buffer gets reused.
    return {
      kind: 'message',
      raw: Buffer.from(this.consume(length + 1)),
    }
  }

  /** A small rest of a big chunk would keep the whole chunk's memory alive. */
  private compact() {
    const backing = this.buffer.buffer.byteLength
    if (this.bufferedBytes > 0 && backing > COMPACT_ABOVE_BYTES && backing > 4 * this.bufferedBytes) {
      this.buffer = Buffer.from(this.buffer.subarray(0, this.bufferedBytes))
    }
  }

  * read(chunk: Buffer): Generator<Frame> {
    this.append(chunk)
    while (true) {
      const frame = this.started
        ? this.nextMessage()
        : this.nextStartupPacket()
      if (!frame) {
        this.compact()
        return
      }
      yield frame
      if (frame.kind === 'invalid') {
        return
      }
    }
  }
}
