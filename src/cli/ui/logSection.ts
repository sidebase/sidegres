import type { LogLine } from './logger.ts'
import { styleText } from 'node:util'
import { escapeControl } from './format.ts'
import { fitWidth } from './info.ts'
import { LOG_LEVEL_STYLES, LOG_ROW_PREFIX_WIDTH, logRowLabel } from './logRow.ts'

/** Log rows a live start screen shows at most, and at least (fewer: no log section, logs print below as before). */
export const LOG_SECTION_MAX_ROWS = 15
export const LOG_SECTION_MIN_ROWS = 3

type Style = Parameters<typeof styleText>[0]

function painter(color: boolean) {
  return (style: Style, text: string) => color
    ? styleText(style, text, { validateStream: false })
    : text
}

/** One terminal cell per character: tabs become spaces, other control characters (`\r`, `\b`, escapes) are shown escaped. */
function cellSafe(text: string) {
  return escapeControl(text.replace(/\t/g, '  '))
}

/** One entry as section rows (`  HH:MM:SS level text`), one per line of its text, each cut to the width. */
export function logEntryRows(line: Pick<LogLine, 'level' | 'plain' | 'at'>, columns: number, color: boolean): string[] {
  const paint = painter(color)
  const [first = '', ...rest] = line.plain.split('\n').map(cellSafe)
  const style = LOG_LEVEL_STYLES[line.level]
  return [
    `${logRowLabel(line)} ${first}`,
    ...rest.map(text => `${' '.repeat(LOG_ROW_PREFIX_WIDTH)}${text}`),
  ].map((text, index) => {
    // Below `columns - 3` cells: with the `│  ` in front the row ends a column before the edge.
    const fitted = fitWidth(text, columns - 3)
    if (style !== undefined)
      return `  ${paint(style, fitted)}`
    return index === 0
      ? `  ${paint('dim', fitted.slice(0, 8))}${fitted.slice(8)}`
      : `  ${fitted}`
  })
}

/**
 * The section below the status rows, unframed: header, then the last rows; `earlier` rows were dropped before `rows`.
 * Each row fits in `columns` with the `│  ` in front, like the log rows.
 */
export function logSectionRows(rows: readonly string[], earlier: number, limit: number, color: boolean, columns: number): string[] {
  if (rows.length === 0 || limit < LOG_SECTION_MIN_ROWS)
    return []
  const paint = painter(color)
  const total = earlier + rows.length
  const shown = total <= limit
    ? rows
    : rows.slice(-(limit - 1))
  return [
    `  ${paint('dim', 'log')}`,
    ...(total <= limit
      ? []
      : [`  ${paint('dim', fitWidth(`… ${total - shown.length} earlier · g full log`, columns - 3))}`]),
    ...shown,
  ]
}
