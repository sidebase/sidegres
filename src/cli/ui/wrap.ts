import stringWidth from 'fast-string-width'

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/**
 * Splits a word wider than `width` cells into full lines and the rest that fits: each line ends after its last `/`
 * that fits (not a leading one), else after its last grapheme that fits (at least one). One pass over the word.
 */
function splitWord(word: string, width: number): { lines: string[], rest: string } {
  const parts = Array.from(graphemes.segment(word), ({ segment }) => ({
    segment,
    cells: stringWidth(segment),
  }))
  let remaining = parts.reduce((sum, part) => sum + part.cells, 0)
  const lines: string[] = []
  let start = 0
  while (remaining > width) {
    let cells = 0
    let fits = start
    let slash = start
    for (let index = start; index < parts.length; index++) {
      const part = parts[index]
      if (part === undefined)
        break
      cells += part.cells
      // A grapheme wider than the line still goes on one.
      if (cells > width && index > start)
        break
      fits = index + 1
      if (part.segment === '/' && index > start)
        slash = fits
    }
    const end = slash > start
      ? slash
      : fits
    let line = ''
    for (let index = start; index < end; index++) {
      const part = parts[index]
      if (part === undefined)
        break
      line += part.segment
      remaining -= part.cells
    }
    lines.push(line)
    start = end
  }
  return {
    lines,
    rest: parts.slice(start).map(part => part.segment).join(''),
  }
}

/** Word wrap to `width` terminal cells (no limit when unknown); a word longer than a line is split, after a `/` when possible (paths keep file names whole). */
export function wrapWords(text: string, width: number | undefined): string[] {
  if (width === undefined || width <= 0)
    return [text]
  const lines: string[] = []
  let line = ''
  let lineCells = 0
  for (const whole of text.split(' ')) {
    let word = whole
    if (stringWidth(word) > width) {
      if (line !== '')
        lines.push(line)
      const split = splitWord(word, width)
      lines.push(...split.lines)
      word = split.rest
      line = ''
      lineCells = 0
    }
    const cells = stringWidth(word)
    if (line !== '' && lineCells + 1 + cells > width) {
      lines.push(line)
      line = word
      lineCells = cells
    }
    else {
      lineCells = line === ''
        ? cells
        : lineCells + 1 + cells
      line = line === ''
        ? word
        : `${line} ${word}`
    }
  }
  lines.push(line)
  return lines
}
