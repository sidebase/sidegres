/** Escapes of string constants and identifiers, decoded so guards read what Postgres runs. */

const ESCAPE = /\\(?:x([\dA-Fa-f]{1,2})|([0-7]{1,3})|u([\dA-Fa-f]{4})|U([\dA-Fa-f]{8})|([\s\S]))/g

/** `E'…'` escapes decoded, so `\x70rogram` reads as `program`. */
export function decodeEscapes(text: string) {
  return text.replace(ESCAPE, (_, hex?: string, octal?: string, short?: string, long?: string, char?: string) => {
    const code = hex ?? short ?? long
    if (code !== undefined)
      return String.fromCodePoint(Math.min(Number.parseInt(code, 16), 0x10FFFF))
    if (octal !== undefined)
      return String.fromCodePoint(Number.parseInt(octal, 8))
    // `\n`, `\t` and the like separate words.
    return char !== undefined && 'bfnrt'.includes(char)
      ? ' '
      : char ?? ''
  })
}

const UNICODE_ESCAPE = /\\(?:\\|\+([\dA-F]{6})|([\dA-F]{4}))/gi

/** `U&'…'` escapes with the default `\` decoded. */
export function decodeUnicodeEscapes(text: string) {
  return text.replace(UNICODE_ESCAPE, (_, long?: string, short?: string) => {
    const code = long ?? short
    return code === undefined
      ? '\\'
      : String.fromCodePoint(Math.min(Number.parseInt(code, 16), 0x10FFFF))
  })
}
