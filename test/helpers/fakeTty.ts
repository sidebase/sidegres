import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, vi } from 'vitest'

/** A stdin stand-in: bytes written to it arrive as keypresses; raw mode changes are recorded. */
export class FakeTty extends PassThrough {
  readonly isTTY = true
  isRaw = false
  readonly rawModes: boolean[] = []

  setRawMode(mode: boolean) {
    this.isRaw = mode
    this.rawModes.push(mode)
    return this
  }

  press(keys: string) {
    this.write(keys)
  }
}

export function textSink() {
  const chunks: string[] = []
  return {
    chunks,
    write: (chunk: string) => chunks.push(chunk),
    get text() {
      return chunks.join('')
    },
  }
}

/** Collects process hooks so tests can fire `exit` or `uncaughtExceptionMonitor`. */
export function fakeProcess() {
  const listeners = new Map<string, Set<() => void>>()
  return {
    hook: (event: string, listener: () => void) => {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
      return () => {
        set.delete(listener)
      }
    },
    emit: (event: string) => {
      for (const listener of listeners.get(event) ?? []) {
        listener()
      }
    },
    count: (event: string) => listeners.get(event)?.size ?? 0,
  }
}

/** Lets keypress parsing and pending promise chains settle. */
export function flush() {
  return new Promise(resolve => setImmediate(resolve))
}

/** What a terminal shows for `text`: applies cursor moves, erases and `\r`; `\n` is CR LF. Colours are dropped. */
export function screen(text: string) {
  const rows: string[][] = [[]]
  let row = 0
  let col = 0
  const line = () => {
    while (rows.length <= row)
      rows.push([])
    return rows[row] ?? []
  }
  // eslint-disable-next-line no-control-regex
  const token = /\u001B\[([?\d;]*)([A-Za-z])|\u001B[\]P][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u001B.|[\r\n]|[^\u001B\r\n]/gu
  for (const [match, params = '', command] of text.matchAll(token)) {
    if (match === '\r') {
      col = 0
    }
    else if (match === '\n') {
      row++
      col = 0
      line()
    }
    else if (command !== undefined) {
      const n = Number(params.replace('?', '') || 1)
      switch (command) {
        case 'A':
          row = Math.max(0, row - n)
          break
        case 'B':
          row += n
          line()
          break
        case 'C':
          col += n
          break
        case 'D':
          col = Math.max(0, col - n)
          break
        case 'G':
          col = n - 1
          break
        case 'H':
          row = 0
          col = 0
          break
        case 'J':
          if (params === '2' || params === '3') {
            rows.splice(0)
            rows.push([])
          }
          else {
            line().splice(col)
            rows.splice(row + 1)
          }
          break
        case 'K':
          if (params === '2')
            line().splice(0)
          else
            line().splice(col)
          break
      }
    }
    else if (!match.startsWith('\u001B')) {
      const current = line()
      while (current.length < col)
        current.push(' ')
      current[col] = match
      col++
    }
  }
  return rows.map(cells => cells.join('').trimEnd()).join('\n').replace(/\n+$/, '')
}

/** Readline edits lines only on a terminal it knows: pins TERM for each test of the calling file. */
export function useKnownTerminal() {
  beforeEach(() => {
    vi.stubEnv('TERM', 'xterm-256color')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })
}
