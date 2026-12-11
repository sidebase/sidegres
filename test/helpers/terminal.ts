import stringWidth from 'fast-string-width'

// eslint-disable-next-line no-control-regex
const TOKEN = /\u001B\[([?\d;]*)([A-Za-z])|\u001B[\]P][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u001B.|[\r\n]|[^\u001B\r\n]/gu

/**
 * A terminal for scenario tests: rows wrap at `columns` (auto-wrap with a pending wrap at the last column, like xterm),
 * cursor-up stops at the top of the visible screen, `\n` is CR LF. Colours are dropped. `resize` reflows wrapped rows
 * like tmux and most terminals. Erasing below from the top left corner keeps the screen in the scrollback, like tmux.
 */
export class Terminal {
  /** Bracketed paste mode (`CSI ? 2004 h` / `l`), as the program last set it. */
  bracketedPaste = false
  private rows: string[][] = [[]]
  // Rows that continue the row above (auto-wrapped).
  private continued = new Set<number>()
  private row = 0
  private col = 0
  // First buffer row on screen: grows as output scrolls, never shrinks (erasing below does not scroll back).
  private top = 0

  columns: number
  height: number

  constructor(columns: number, height: number) {
    this.columns = columns
    this.height = height
  }

  private line() {
    while (this.rows.length <= this.row)
      this.rows.push([])
    this.top = Math.max(this.top, this.rows.length - this.height)
    return this.rows[this.row] ?? []
  }

  private newline(wrap = false) {
    this.row++
    this.col = 0
    this.line()
    if (wrap)
      this.continued.add(this.row)
    else
      this.continued.delete(this.row)
  }

  private truncate(rows: number) {
    this.rows.splice(rows)
    for (const row of this.continued) {
      if (row >= rows)
        this.continued.delete(row)
    }
  }

  /** New size; logical lines are rewrapped at the new width and the cursor keeps its place in its line. */
  resize(columns: number, height: number) {
    const lines: Array<{ cells: string[], cursor?: number }> = []
    this.rows.forEach((cells, index) => {
      const padded = index === this.row
        ? [
            ...cells,
            ...' '.repeat(Math.max(0, this.col - cells.length)).split(''),
          ]
        : cells
      const current = lines.at(-1)
      if (this.continued.has(index) && current !== undefined) {
        if (index === this.row)
          current.cursor = current.cells.length + this.col
        current.cells.push(...padded)
      }
      else {
        lines.push({
          cells: [...padded],
          ...(index === this.row
            ? { cursor: this.col }
            : {}),
        })
      }
    })
    this.columns = columns
    this.height = height
    this.rows = []
    this.continued = new Set()
    for (const line of lines) {
      const start = this.rows.length
      const count = Math.max(1, Math.ceil(line.cells.length / columns))
      for (let part = 0; part < count; part++) {
        if (part > 0)
          this.continued.add(this.rows.length)
        this.rows.push(line.cells.slice(part * columns, (part + 1) * columns))
      }
      if (line.cursor !== undefined) {
        // A cursor right after a full row stays on it (pending wrap).
        const offset = line.cursor > 0 && line.cursor % columns === 0
          ? line.cursor - 1
          : line.cursor
        this.row = start + Math.floor(offset / columns)
        this.col = line.cursor - Math.floor(offset / columns) * columns
      }
    }
    this.top = Math.max(0, this.rows.length - height)
  }

  write(text: string) {
    for (const [match, params = '', command] of text.matchAll(TOKEN)) {
      if (match === '\r') {
        this.col = 0
      }
      else if (match === '\n') {
        this.newline()
      }
      else if (command !== undefined) {
        const n = Number(params.replace('?', '') || 1)
        switch (command) {
          case 'A':
            this.row = Math.max(this.top, this.row - n)
            this.col = Math.min(this.col, this.columns - 1)
            break
          case 'B':
            // Stops at the bottom row of the screen.
            this.row = Math.min(this.row + n, this.top + this.height - 1)
            this.line()
            break
          case 'C':
            this.col = Math.min(this.columns - 1, this.col + n)
            break
          case 'D':
            this.col = Math.max(0, Math.min(this.col, this.columns - 1) - n)
            break
          case 'G':
            this.col = n - 1
            break
          case 'H':
            this.row = this.top
            this.col = 0
            break
          case 'J':
            if (params === '2') {
              // The screen only; the scrollback above it stays.
              this.truncate(this.top)
              this.line()
            }
            else if (params === '3') {
              this.rows.splice(0, this.top)
              this.continued = new Set([...this.continued].filter(row => row >= this.top).map(row => row - this.top))
              this.row = Math.max(0, this.row - this.top)
              this.top = 0
              this.line()
            }
            else if (this.row === this.top && this.col === 0) {
              // Like tmux: from the top left corner, the used part of the screen goes into the scrollback.
              const used = this.rows.findLastIndex(cells => cells.join('').trim() !== '') + 1
              this.truncate(Math.max(this.top, used))
              this.row = this.rows.length
              this.top = this.row
              this.line()
              this.continued.delete(this.row)
            }
            else {
              this.line().splice(this.col)
              this.truncate(this.row + 1)
            }
            break
          case 'h':
          case 'l':
            if (params === '?2004')
              this.bracketedPaste = command === 'h'
            break
          case 'K':
            if (params === '2')
              this.line().splice(0)
            else
              this.line().splice(this.col)
            break
        }
      }
      else if (!match.startsWith('\u001B')) {
        const width = stringWidth(match)
        if (width === 0)
          continue
        if (this.col + width > this.columns)
          this.newline(true)
        const current = this.line()
        while (current.length < this.col)
          current.push(' ')
        current[this.col] = match
        if (width === 2)
          current[this.col + 1] = ''
        this.col += width
      }
    }
  }

  /** Everything written (scrollback included), trailing spaces and empty rows trimmed. */
  text() {
    return this.rows.map(cells => cells.join('').trimEnd()).join('\n').replace(/\n+$/, '')
  }
}
