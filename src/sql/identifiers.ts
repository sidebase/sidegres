import { Buffer } from 'node:buffer'

/** A Postgres identifier as a quoted name: `"a""b"`. */
export function quoteIdent(name: string) {
  return `"${name.replaceAll('"', '""')}"`
}

/** Longest identifier in bytes (NAMEDATALEN - 1). */
const MAX_IDENTIFIER_BYTES = 63

/** `name` as Postgres stores it: cut to 63 bytes at a character boundary. */
export function truncateIdentifier(name: string) {
  if (name.length * 3 <= MAX_IDENTIFIER_BYTES)
    return name
  let bytes = 0
  let end = 0
  for (const char of name) {
    const size = Buffer.byteLength(char)
    if (bytes + size > MAX_IDENTIFIER_BYTES)
      return name.slice(0, end)
    bytes += size
    end += char.length
  }
  return name
}
