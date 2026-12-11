import type { KeyOutput } from './keys.ts'

// eslint-disable-next-line no-control-regex
const MOVES = /\u001B\[(\d*)([AB])|\n/g

/**
 * `output` with a probe for how far the cursor went below a mark: newlines and cursor moves since `mark()`, deepest
 * point kept. Long rows wrapping on their own are not counted (prompts and blocks fit their rows to the width).
 */
export function trackCursorDepth(sink: KeyOutput) {
  let depth = 0
  let deepest = 0
  const output: KeyOutput = {
    get isTTY() {
      return sink.isTTY
    },
    get columns() {
      return sink.columns
    },
    get rows() {
      return sink.rows
    },
    write(chunk: string) {
      for (const [match, count = '', direction] of chunk.matchAll(MOVES)) {
        const rows = match === '\n'
          ? 1
          : Number(count || 1)
        depth += direction === 'A'
          ? -rows
          : rows
        deepest = Math.max(deepest, depth)
      }
      return sink.write(chunk)
    },
    on: (event, listener) => sink.on?.(event, listener),
    off: (event, listener) => sink.off?.(event, listener),
  }
  return {
    output,
    /** The cursor is at the mark now (right below a view). */
    mark() {
      depth = 0
      deepest = 0
    },
    /** Rows the cursor went below the mark at most since. */
    get deepest() {
      return deepest
    },
  }
}
