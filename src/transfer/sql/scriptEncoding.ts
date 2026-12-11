import { Buffer } from 'node:buffer'
import { createReadStream } from 'node:fs'
import { SidegresError } from '../../errors.ts'

/** Postgres encoding names (cleaned: lower case, alphanumerics only) and their aliases, as WHATWG decoder labels. */
const DECODER_LABELS: Readonly<Record<string, string>> = {
  utf8: 'utf-8',
  unicode: 'utf-8',
  // No conversion: the bytes were read as UTF8 before client_encoding support existed.
  sqlascii: 'utf-8',
  latin1: 'latin1',
  iso88591: 'latin1',
  latin2: 'iso-8859-2',
  iso88592: 'iso-8859-2',
  latin3: 'iso-8859-3',
  iso88593: 'iso-8859-3',
  latin4: 'iso-8859-4',
  iso88594: 'iso-8859-4',
  latin5: 'latin5',
  iso88599: 'latin5',
  latin6: 'iso-8859-10',
  iso885910: 'iso-8859-10',
  latin7: 'iso-8859-13',
  iso885913: 'iso-8859-13',
  latin8: 'iso-8859-14',
  iso885914: 'iso-8859-14',
  latin9: 'iso-8859-15',
  iso885915: 'iso-8859-15',
  latin10: 'iso-8859-16',
  iso885916: 'iso-8859-16',
  iso88595: 'iso-8859-5',
  iso88596: 'iso-8859-6',
  iso88597: 'iso-8859-7',
  iso88598: 'iso-8859-8',
  win866: 'ibm866',
  alt: 'ibm866',
  win874: 'windows-874',
  win1250: 'windows-1250',
  win1251: 'windows-1251',
  win: 'windows-1251',
  win1252: 'windows-1252',
  win1253: 'windows-1253',
  win1254: 'windows-1254',
  win1255: 'windows-1255',
  win1256: 'windows-1256',
  win1257: 'windows-1257',
  win1258: 'windows-1258',
  koi8: 'koi8-r',
  koi8r: 'koi8-r',
  koi8u: 'koi8-u',
  sjis: 'shift_jis',
  shiftjis: 'shift_jis',
  mskanji: 'shift_jis',
  eucjp: 'euc-jp',
  euckr: 'euc-kr',
  euccn: 'gbk',
  gbk: 'gbk',
  cp936: 'gbk',
  gb18030: 'gb18030',
  big5: 'big5',
}

const SET_ENCODING = /^SET\s+(?:(?:SESSION|LOCAL)\s+)?(?:client_encoding\s*(?:=|\bTO\b)|NAMES\b)\s*(?:'([^']*)'|"([^"]*)"|(\w+))$/i
/** A chunk with one of these may switch the encoding: it is decoded line by line. */
const MAY_SWITCH = /client_encoding|names/i
/** Latches cutting until the next `;`: a bare word such as "surnames" in COPY data must not. */
const SET_START = /\bSET\s+(?:(?:SESSION|LOCAL)\s+)?(?:client_encoding|NAMES)\b/i
const NEWLINE = 0x0A
/** Never a trail byte in any supported encoding: a safe place to cut, and where a SET ends mid-line. */
const SEMICOLON = 0x3B
/** Bytes of the previous chunk checked with the next one, so a SET split across chunks is still seen. */
const CARRY_BYTES = 4096
/** ISO-8859-9 differs from ISO-8859-1 in six code points. */
const LATIN5_CHANGES: Readonly<Record<string, string>> = {
  Ð: '\u011E',
  Ý: '\u0130',
  Þ: '\u015E',
  ð: '\u011F',
  ý: '\u0131',
  þ: '\u015F',
}
const LATIN5_CHANGED = /[\u00D0\u00DD\u00DE]/gi

/** Like Postgres `clean_encoding_name`: case and non-alphanumerics do not count. */
function cleanEncoding(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** The encoding a plain `SET client_encoding …` / `SET NAMES …` statement sets, or null for any other statement. */
export function plainClientEncodingSet(sql: string): string | null {
  const match = SET_ENCODING.exec(sql.trim())
  return match
    ? match[1] ?? match[2] ?? match[3] ?? null
    : null
}

/** WHATWG decoder label for a Postgres encoding name; `IMPORT_FAILED` for one that cannot be decoded. */
export function decoderLabel(encoding: string) {
  const cleaned = cleanEncoding(encoding)
  const label = cleaned === 'default'
    ? 'utf-8'
    : DECODER_LABELS[cleaned]
  if (label === undefined) {
    throw new SidegresError('IMPORT_FAILED', `The script sets client_encoding to ${encoding}, which an import cannot read. Convert the file to UTF8 first, e.g. with iconv.`, {
      details: { encoding },
    })
  }
  return label
}

interface Decoder {
  decode: (bytes: Uint8Array) => string
  flush: () => string
}

function latin1Text(bytes: Uint8Array) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1')
}

function invalidBytes(label: string, cause: unknown) {
  return new SidegresError('IMPORT_FAILED', `The script contains a byte sequence that is not valid ${label}. Nothing was changed.`, {
    cause,
    details: { encoding: label },
  })
}

/**
 * Exact ISO-8859-1 and ISO-8859-9: WHATWG maps both to windows-125x, which differ in 0x80–0x9F. Other non-UTF8 decoders
 * are fatal, like Postgres (22021); UTF8 keeps replacing invalid bytes as before.
 */
function createDecoder(label: string): Decoder {
  if (label === 'latin1') {
    return {
      decode: latin1Text,
      flush: () => '',
    }
  }
  if (label === 'latin5') {
    return {
      decode: bytes => latin1Text(bytes).replace(LATIN5_CHANGED, char => LATIN5_CHANGES[char] ?? char),
      flush: () => '',
    }
  }
  const decoder = new TextDecoder(label, { fatal: label !== 'utf-8' })
  function guarded(run: () => string) {
    try {
      return run()
    }
    catch (error) {
      throw invalidBytes(label, error)
    }
  }
  return {
    decode: bytes => guarded(() => decoder.decode(bytes, { stream: true })),
    flush: () => guarded(() => decoder.decode()),
  }
}

/**
 * Reads a script file as text, starting as UTF8. `setEncoding` switches the decoding for the bytes not read yet, so a
 * script's `SET client_encoding` is honored by transcoding to UTF8 instead of by PGlite. Chunks that may hold such a SET
 * are handed out line by line; the switch then applies from the next line on.
 */
export class ScriptSource {
  private readonly file: string
  private decoder = createDecoder('utf-8')
  private label = 'utf-8'

  constructor(file: string) {
    this.file = file
  }

  get encodingLabel() {
    return this.label
  }

  setEncoding(encoding: string) {
    const label = decoderLabel(encoding)
    if (label === this.label) {
      return
    }
    this.decoder.flush()
    this.decoder = createDecoder(label)
    this.label = label
  }

  async* text(): AsyncGenerator<string> {
    let carried = ''
    // A SET of the encoding started and no `;` since: the SET may still end in a later chunk, however much space or comment follows.
    let open: boolean = false
    for await (const chunk of createReadStream(this.file)) {
      if (!(chunk instanceof Uint8Array)) {
        continue
      }
      const text = latin1Text(chunk)
      const probe = carried + text
      carried = probe.slice(-CARRY_BYTES)
      const lastSemicolon = text.lastIndexOf(';')
      const switching: boolean = open || MAY_SWITCH.test(probe)
      open = lastSemicolon === -1
        ? open || SET_START.test(probe)
        : SET_START.test(probe.slice(probe.length - text.length + lastSemicolon + 1))
      if (!switching) {
        yield this.decoder.decode(chunk)
        continue
      }
      // Up to each line end or `;`: the switch then applies right after the SET, also later on the same line.
      let start = 0
      for (let index = 0; index < chunk.length; index++) {
        if (chunk[index] === NEWLINE || chunk[index] === SEMICOLON) {
          yield this.decoder.decode(chunk.subarray(start, index + 1))
          start = index + 1
        }
      }
      if (start < chunk.length) {
        yield this.decoder.decode(chunk.subarray(start))
      }
    }
    const rest = this.decoder.flush()
    if (rest !== '') {
      yield rest
    }
  }
}
