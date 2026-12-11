import type { LogLine } from '../../ui/logger.ts'
import type { ResultBlock } from '../result.ts'
import { LOG_LEVEL_STYLES, logRowLabel } from '../../ui/logRow.ts'
import { neutralResultBlock } from '../result.ts'

/** The `g` output: the recent log lines, oldest first, one row per line of their text, wrapped under the text column. */
export function recentLogBlock(lines: readonly Pick<LogLine, 'level' | 'plain' | 'at'>[]): ResultBlock {
  if (lines.length === 0)
    return neutralResultBlock('Log · nothing logged yet')
  const details = lines.flatMap((line) => {
    const style = LOG_LEVEL_STYLES[line.level]
    const styled = style === undefined
      ? {}
      : { style }
    const [first = '', ...rest] = line.plain.replace(/\t/g, '  ').split('\n')
    return [
      {
        label: logRowLabel(line),
        value: first,
        ...styled,
      },
      ...rest.map(text => ({ label: '', value: text, ...styled })),
    ]
  })
  return {
    ...neutralResultBlock(`Log (${lines.length} ${lines.length === 1
      ? 'line'
      : 'lines'})`, details),
    // `HH:MM:SS level text` like the start screen's log section.
    labelGap: ' ',
  }
}
