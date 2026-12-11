import { SidegresError } from '../../errors.ts'

export type ScriptItem
  = | { kind: 'statement', sql: string, line: number }
    | { kind: 'copy', sql: string, data: Uint8Array<ArrayBuffer>, line: number }

export interface ScriptReaderOptions {
  database?: string
}

type State
  = | { kind: 'normal' }
    | { kind: 'quoted', quote: '\'' | '"', escapes: boolean }
    | { kind: 'dollar', tag: string }
    | { kind: 'lineComment' }
    | { kind: 'blockComment', depth: number }
    | { kind: 'copyRest' }
    | { kind: 'copyData' }

interface PendingCopy {
  sql: string
  line: number
  parts: string[]
}

function isNonAscii(char: string) {
  return char.charCodeAt(0) >= 0x80
}

function isIdentChar(char: string) {
  return /[\w$]/.test(char) || isNonAscii(char)
}

function isTagChar(char: string, first: boolean) {
  return (first ? /[A-Z_]/i : /\w/).test(char) || isNonAscii(char)
}
const ROUTINE_KINDS = new Set(['function', 'procedure'])
const SKIPPED_META = new Set(['restrict', 'unrestrict'])
const CONNECT_META = new Set(['connect', 'c'])

function unsupported(command: string, line: number, reason?: string) {
  return new SidegresError(
    'SCRIPT_UNSUPPORTED',
    `${reason ?? `Unsupported psql command \\${command}`} at line ${line}`,
    {
      details: { line, command },
    },
  )
}

function splitMetaArgs(text: string) {
  const args: string[] = []
  const pattern = /"((?:[^"]|"")*)"|'((?:[^'\\]|\\.|'')*)'|(\S+)/g
  for (const match of text.matchAll(pattern)) {
    args.push(match[1]?.replaceAll('""', '"') ?? match[2]?.replaceAll('\'\'', '\'') ?? match[3] ?? '')
  }
  return args
}

function connectTarget(args: string[]) {
  const target = args.find(arg => !arg.startsWith('-'))
  if (target === undefined || target === '-') {
    return undefined
  }
  if (!target.includes('=')) {
    return target
  }
  const match = /(?:^|\s)dbname\s*=\s*(?:'((?:[^'\\]|\\.)*)'|(\S+))/.exec(target)
  return match?.[1]?.replaceAll(/\\(.)/g, '$1') ?? match?.[2]
}

function isCreateRoutine(words: string[]) {
  const [first, second, third, fourth] = words
  if (first !== 'create') {
    return false
  }
  if (second === 'or' && third === 'replace') {
    return fourth !== undefined && ROUTINE_KINDS.has(fourth)
  }
  return second !== undefined && ROUTINE_KINDS.has(second)
}

function isCopyFromStdin(skeleton: string) {
  return /^COPY\b/i.test(skeleton) && /\bFROM\s+STDIN\b/i.test(skeleton)
}

export function isPlainScript(head: string) {
  return !/^[ \t]*\\/m.test(head) && !/\bCOPY\s[^;]*\bFROM\s+STDIN\b/i.test(head)
}

export class ScriptReader {
  private readonly database: string
  private readonly encoder = new TextEncoder()
  private buf = ''
  private pos = 0
  private line = 1
  private atLineStart = true
  private eof = false
  private state: State = { kind: 'normal' }
  private startIndex = -1
  private startLine = 0
  private skeleton = ''
  private lastEnd = 0
  private word = ''
  private leadWords: string[] = []
  private parenDepth = 0
  private beginDepth = 0
  private copy: PendingCopy | null = null
  private items: ScriptItem[] = []

  constructor(options: ScriptReaderOptions = {}) {
    this.database = options.database ?? 'postgres'
  }

  push(chunk: string): ScriptItem[] {
    if (this.eof) {
      throw new Error('ScriptReader already ended')
    }
    this.buf += chunk
    this.run()
    return this.drain()
  }

  end(): ScriptItem[] {
    if (this.eof) {
      return []
    }
    this.eof = true
    this.run()
    if (this.copy !== null) {
      throw unsupported('.', this.copy.line, 'COPY data without terminating \\.')
    }
    if (this.startIndex !== -1) {
      const open = this.state.kind === 'quoted' || this.state.kind === 'dollar'
      this.emitStatement(open
        ? this.buf.slice(this.startIndex).trimEnd()
        : this.buf.slice(this.startIndex, this.lastEnd))
      this.startIndex = -1
    }
    this.buf = ''
    this.pos = 0
    return this.drain()
  }

  private drain() {
    const items = this.items
    this.items = []
    return items
  }

  private run() {
    while (this.pos < this.buf.length) {
      if (!this.step()) {
        break
      }
    }
    const keepFrom = this.startIndex === -1
      ? this.pos
      : this.startIndex
    if (keepFrom > 0) {
      this.buf = this.buf.slice(keepFrom)
      this.pos -= keepFrom
      if (this.startIndex !== -1) {
        this.startIndex = 0
        this.lastEnd -= keepFrom
      }
    }
  }

  private consume(count: number) {
    const end = Math.min(this.pos + count, this.buf.length)
    for (let index = this.pos; index < end; index++) {
      const char = this.buf[index]
      if (char === '\n') {
        this.line++
        this.atLineStart = true
      }
      else if (char !== ' ' && char !== '\t' && char !== '\r') {
        this.atLineStart = false
      }
    }
    this.pos = end
  }

  private missing(index: number) {
    return index >= this.buf.length && !this.eof
  }

  private markStart() {
    if (this.startIndex === -1) {
      this.startIndex = this.pos
      this.startLine = this.line
    }
  }

  private step(): boolean {
    switch (this.state.kind) {
      case 'normal':
        return this.stepNormal()
      case 'quoted':
        return this.stepQuoted(this.state.quote, this.state.escapes)
      case 'dollar':
        return this.stepDollar(this.state.tag)
      case 'lineComment':
        return this.stepLineComment()
      case 'blockComment':
        return this.stepBlockComment(this.state)
      case 'copyRest':
        return this.stepCopyRest()
      case 'copyData':
        return this.stepCopyData()
    }
  }

  private stepNormal(): boolean {
    const char = this.buf[this.pos]
    const next = this.buf[this.pos + 1]
    if (char !== undefined && !isIdentChar(char)) {
      this.endWord()
    }
    if (char === '\\' && this.atLineStart) {
      return this.stepMeta()
    }
    if ((char === '-' || char === '/') && this.missing(this.pos + 1)) {
      return false
    }
    if (char === '-' && next === '-') {
      this.enterComment({ kind: 'lineComment' })
      return true
    }
    if (char === '/' && next === '*') {
      this.enterComment({ kind: 'blockComment', depth: 1 })
      return true
    }
    if (char === '\'' || char === '"') {
      this.markStart()
      this.skeleton += ' '
      this.state = { kind: 'quoted', quote: char, escapes: char === '\'' && this.hasEscapePrefix() }
      this.consume(1)
      return true
    }
    if (char === '$' && !this.isIdentAt(this.pos - 1)) {
      const tag = this.readDollarTag()
      if (tag === null) {
        return false
      }
      if (tag !== undefined) {
        this.markStart()
        this.skeleton += ' '
        this.state = { kind: 'dollar', tag }
        this.consume(tag.length)
        this.lastEnd = this.pos
        return true
      }
    }
    if (char === ';' && this.parenDepth === 0 && this.beginDepth === 0) {
      this.finishStatement()
      return true
    }
    if (char === undefined) {
      return false
    }
    if (/\s/.test(char)) {
      if (this.startIndex !== -1) {
        this.skeleton += char
      }
    }
    else {
      this.markStart()
      this.skeleton += char
      this.trackToken(char)
      this.consume(1)
      this.lastEnd = this.pos
      return true
    }
    this.consume(1)
    return true
  }

  private trackToken(char: string) {
    if (isIdentChar(char)) {
      this.word += char
    }
    else if (char === '(') {
      this.parenDepth++
    }
    else if (char === ')' && this.parenDepth > 0) {
      this.parenDepth--
    }
  }

  // Mirrors psql: inside CREATE FUNCTION / PROCEDURE, `;` between BEGIN (or CASE) and END does not end the statement.
  private endWord() {
    if (this.word === '') {
      return
    }
    const word = this.word.toLowerCase()
    this.word = ''
    if (this.leadWords.length < 4) {
      this.leadWords.push(word)
    }
    if (this.parenDepth > 0 || !isCreateRoutine(this.leadWords)) {
      return
    }
    if (word === 'begin' || (word === 'case' && this.beginDepth > 0)) {
      this.beginDepth++
    }
    else if (word === 'end' && this.beginDepth > 0) {
      this.beginDepth--
    }
  }

  private enterComment(state: State) {
    if (this.startIndex !== -1) {
      this.skeleton += ' '
    }
    this.state = state
    this.consume(2)
  }

  private isIdentAt(index: number) {
    if (index < 0 || (this.startIndex !== -1 && index < this.startIndex)) {
      return false
    }
    const char = this.buf[index]
    return char !== undefined && isIdentChar(char)
  }

  private hasEscapePrefix() {
    const prefix = this.buf[this.pos - 1]
    return (prefix === 'E' || prefix === 'e')
      && this.startIndex !== -1
      && this.pos - 1 >= this.startIndex
      && !this.isIdentAt(this.pos - 2)
  }

  // null: needs more input; undefined: not a dollar quote
  private readDollarTag(): string | null | undefined {
    let index = this.pos + 1
    while (index < this.buf.length) {
      const char = this.buf[index] ?? ''
      if (char === '$') {
        return this.buf.slice(this.pos, index + 1)
      }
      if (!isTagChar(char, index === this.pos + 1)) {
        return undefined
      }
      index++
    }
    return this.eof ? undefined : null
  }

  private stepQuoted(quote: '\'' | '"', escapes: boolean): boolean {
    const char = this.buf[this.pos]
    if (escapes && char === '\\') {
      if (this.missing(this.pos + 1)) {
        return false
      }
      this.consume(2)
      return true
    }
    if (char === quote) {
      if (this.missing(this.pos + 1)) {
        return false
      }
      if (this.buf[this.pos + 1] === quote) {
        this.consume(2)
        return true
      }
      this.consume(1)
      this.lastEnd = this.pos
      this.state = { kind: 'normal' }
      return true
    }
    this.consume(1)
    return true
  }

  private stepDollar(tag: string): boolean {
    const found = this.buf.indexOf(tag, this.pos)
    if (found === -1) {
      if (this.eof) {
        this.consume(this.buf.length - this.pos)
        return true
      }
      this.consume(Math.max(0, this.buf.length - this.pos - tag.length + 1))
      return false
    }
    this.consume(found + tag.length - this.pos)
    this.lastEnd = this.pos
    this.state = { kind: 'normal' }
    return true
  }

  private stepLineComment(): boolean {
    const found = this.buf.indexOf('\n', this.pos)
    if (found === -1) {
      this.consume(this.buf.length - this.pos)
      return this.eof
    }
    this.consume(found - this.pos)
    this.state = { kind: 'normal' }
    return true
  }

  private stepBlockComment(state: { kind: 'blockComment', depth: number }): boolean {
    const char = this.buf[this.pos]
    if ((char === '/' || char === '*') && this.missing(this.pos + 1)) {
      return false
    }
    const pair = this.buf.slice(this.pos, this.pos + 2)
    if (pair === '/*') {
      state.depth++
      this.consume(2)
    }
    else if (pair === '*/') {
      state.depth--
      this.consume(2)
      if (state.depth === 0) {
        this.state = { kind: 'normal' }
      }
    }
    else {
      this.consume(1)
    }
    return true
  }

  private stepMeta(): boolean {
    let end = this.buf.indexOf('\n', this.pos)
    if (end === -1) {
      if (!this.eof) {
        return false
      }
      end = this.buf.length
    }
    const text = this.buf.slice(this.pos + 1, end).replace(/\r$/, '')
    const command = /^\S*/.exec(text)?.[0] ?? ''
    this.checkMeta(command, text.slice(command.length))
    if (this.startIndex === -1) {
      this.consume(end - this.pos)
    }
    else {
      this.buf = this.buf.slice(0, this.pos) + this.buf.slice(end)
    }
    return true
  }

  private checkMeta(command: string, rest: string) {
    if (SKIPPED_META.has(command)) {
      return
    }
    if (CONNECT_META.has(command)) {
      const target = connectTarget(splitMetaArgs(rest))
      if (target === undefined || target === this.database) {
        return
      }
      throw unsupported(command, this.line, `\\${command} to another database (${target})`)
    }
    throw unsupported(command, this.line)
  }

  private finishStatement() {
    if (this.startIndex === -1) {
      this.consume(1)
      return
    }
    const sql = this.buf.slice(this.startIndex, this.lastEnd)
    const isCopy = isCopyFromStdin(this.skeleton)
    this.startIndex = -1
    this.skeleton = ''
    this.leadWords = []
    this.parenDepth = 0
    this.beginDepth = 0
    this.consume(1)
    if (isCopy) {
      this.copy = { sql, line: this.startLine, parts: [] }
      this.state = { kind: 'copyRest' }
      return
    }
    this.emitStatement(sql)
  }

  private emitStatement(sql: string) {
    this.items.push({ kind: 'statement', sql, line: this.startLine })
  }

  private stepCopyRest(): boolean {
    const found = this.buf.indexOf('\n', this.pos)
    if (found === -1) {
      this.consume(this.buf.length - this.pos)
      return this.eof
    }
    this.consume(found + 1 - this.pos)
    this.state = { kind: 'copyData' }
    return true
  }

  private stepCopyData(): boolean {
    const copy = this.copy
    if (copy === null) {
      throw new Error('COPY state without pending COPY')
    }
    const found = this.buf.indexOf('\n', this.pos)
    if (found === -1 && !this.eof) {
      return false
    }
    const end = found === -1
      ? this.buf.length
      : found + 1
    const text = this.buf.slice(this.pos, end)
    if (text.replace(/\r?\n$/, '') === '\\.') {
      this.items.push({
        kind: 'copy',
        sql: copy.sql,
        data: this.encoder.encode(copy.parts.join('')),
        line: copy.line,
      })
      this.copy = null
      this.state = { kind: 'normal' }
    }
    else {
      copy.parts.push(text)
    }
    this.pos = end
    if (found !== -1) {
      this.line++
      this.atLineStart = true
    }
    return true
  }
}

export async function* readScript(
  chunks: AsyncIterable<string> | Iterable<string>,
  options: ScriptReaderOptions = {},
): AsyncGenerator<ScriptItem> {
  const reader = new ScriptReader(options)
  for await (const chunk of chunks) {
    yield* reader.push(chunk)
  }
  yield* reader.end()
}
