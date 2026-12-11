import type { LogLine } from './logger.ts'
import { localClockTime } from '../../transfer/files.ts'

export type LogLevelStyle = 'dim' | 'yellow' | 'red'

/** Row colour per level; info rows stay plain. */
export const LOG_LEVEL_STYLES: Readonly<Record<LogLine['level'], LogLevelStyle | undefined>> = {
  debug: 'dim',
  info: undefined,
  warn: 'yellow',
  error: 'red',
}

/** `HH:MM:SS level`, the level 5 wide; the text follows after one space. */
export function logRowLabel(line: Pick<LogLine, 'level' | 'at'>) {
  return `${localClockTime(line.at)} ${line.level.padEnd(5)}`
}

/** Cells before the text: the label and its space. */
export const LOG_ROW_PREFIX_WIDTH = 15
