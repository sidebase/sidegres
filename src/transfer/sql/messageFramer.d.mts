import type { PGlite } from '@electric-sql/pglite'

export declare class MessageFramer {
  get pendingBytes(): number
  /** Returns the complete messages, joined, or `null` if none are complete yet. Keeps a copy of the partial tail. */
  push(bytes: Uint8Array): Uint8Array | null
}

type FramedMembers = Pick<PGlite, 'execProtocolRawStream'> | Pick<PGlite, 'execProtocolRawSync'>

export declare function framePGliteForDump<T extends FramedMembers>(pglite: T): { pg: T, framer: MessageFramer }
