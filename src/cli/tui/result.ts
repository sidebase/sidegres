import type { SeedResult } from '../../seed/index.ts'
import type { TransferResult } from '../../transfer/index.ts'
import type { LogLevelStyle } from '../ui/logRow.ts'
import { z } from 'zod'
import { adoptForeignError, describeError, SidegresError } from '../../errors.ts'
import { afterOutputTail } from '../../seed/after.ts'
import { SCHEMA_CHANGED_NOTE } from '../../seed/schemaChange.ts'
import { errorHint } from '../exitCodes.ts'
import { escapeControl, formatDuration } from '../ui/format.ts'
import { formatBytes } from '../ui/progress.ts'
import { paramPairs } from '../ui/seed.ts'

export interface ResultDetail {
  label: string
  value: string
  /** Never wrapped (e.g. URLs, so a double-click copies them whole); the terminal soft-wraps it. */
  nowrap?: boolean
  /** Colours the row (label and value), e.g. a warning log line. */
  style?: LogLevelStyle
}

/** The end of every TUI action. */
export interface ResultBlock {
  status: 'ok' | 'neutral' | 'error'
  title: string
  durationMs?: number | null
  details: ResultDetail[]
  hint?: string | null
  /** Held warn and error log lines; the session fills them from the logger. */
  heldWarnings?: number
  heldErrors?: number
  /** Between the labels and the values. Default: two spaces. */
  labelGap?: string
}

const SEED_TITLES: Readonly<Record<SeedResult['operation'], string>> = {
  'seed': 'Seeded',
  'seed.refresh': 'Refreshed',
  'seed.reset': 'Reset to the seeded state',
  'seed.undo': 'Restored the data from before the seed',
}

/** The transfers a guided action runs and shows with `transferResultBlock` (capture has its own block). */
const GUIDED_TRANSFER_TITLES = {
  'export': 'Exported',
  'snapshot.save': 'Snapshot saved',
  'snapshot.restore': 'Snapshot restored',
} as const satisfies Partial<Record<TransferResult['operation'], string>>

export type GuidedTransfer = keyof typeof GUIDED_TRANSFER_TITLES

function count(value: number) {
  return value.toLocaleString('en-US')
}

function detail(label: string, value: string): ResultDetail {
  return { label, value }
}

/** `afterShown`: after lines the phase view showed at the end (`PhaseView.afterShown`); without any only their count is given. */
export function seedResultBlock(result: SeedResult, options: { afterShown?: number } = {}): ResultBlock {
  // Undo restored data that did not come from this seed: no label, version or params.
  const undo = result.operation === 'seed.undo'
  const source = undo
    ? ''
    : [result.label, result.version].filter(part => part !== '').map(escapeControl).join(' ')
  const details = [
    detail('tables', count(result.tableCount)),
    detail('rows', count(result.rowCount)),
  ]
  if (Object.keys(result.params).length > 0 && !undo) {
    details.push(detail('params', paramPairs(result.params)))
  }
  if (result.verify !== null) {
    details.push(detail('verify', `${result.verify.total - result.verify.failed.length}/${result.verify.total} ok`))
  }
  if (result.afterDurationMs !== null) {
    const lines = result.afterLines
    const shown = options.afterShown ?? 0
    const counted = lines === 0
      ? ''
      : shown > 0 && lines > shown
        ? ` (${lines} lines, last ${shown} shown)`
        : ` (${lines} ${lines === 1
          ? 'line'
          : 'lines'})`
    details.push(detail('after', `finished in ${formatDuration(result.afterDurationMs)}${counted}`))
  }
  if (result.afterChangedSchema) {
    details.push({
      ...detail('after', SCHEMA_CHANGED_NOTE),
      style: 'dim',
    })
  }
  if (result.fromCache) {
    details.push(detail('source', 'from cache'))
  }
  return {
    status: 'ok',
    title: source === ''
      ? SEED_TITLES[result.operation]
      : `${SEED_TITLES[result.operation]} ${source}`,
    durationMs: result.durationMs,
    details,
  }
}

/** `file` with its size; none without a file. */
export function fileDetails(result: Pick<TransferResult, 'file' | 'sizeBytes'>): ResultDetail[] {
  return result.file === null
    ? []
    : [
        detail('file', `${escapeControl(result.file)}${result.sizeBytes === null
          ? ''
          : ` (${formatBytes(result.sizeBytes)})`}`),
      ]
}

export function statementDetails(result: TransferResult): ResultDetail[] {
  return result.statementCount === undefined || result.statementCount === null
    ? []
    : [
        detail('statements', count(result.statementCount)),
      ]
}

/** `changes` (the table count or none), then one row per table. */
export function changeDetails(changes: NonNullable<TransferResult['changes']>): ResultDetail[] {
  return [
    detail('changes', changes.length === 0
      ? 'none'
      : `${changes.length} ${changes.length === 1
        ? 'table'
        : 'tables'}`),
    ...changes.map(change => detail('', `${escapeControl(change.table)}  +${change.inserted} ~${change.updated} -${change.deleted}`)),
  ]
}

/** `label` names the subject, e.g. a snapshot name; empty for none. Export and snapshots report a file, tables and rows only. */
export function transferResultBlock(operation: GuidedTransfer, label: string, result: Pick<TransferResult, 'file' | 'sizeBytes' | 'tableCount' | 'rowCount' | 'durationMs'>): ResultBlock {
  const title = GUIDED_TRANSFER_TITLES[operation]
  return {
    status: 'ok',
    title: label === ''
      ? title
      : `${title} ${escapeControl(label)}`,
    durationMs: result.durationMs,
    details: [
      ...fileDetails(result),
      detail('tables', count(result.tableCount)),
      detail('rows', count(result.rowCount)),
    ],
  }
}

const failureDetails = z.object({
  phase: z.string().optional(),
  file: z.string().optional(),
})

/** `Seed verify failed in data.sql: x` → `x`: phase and file are shown as details. */
const SEED_FAILED_PREFIX = /^Seed \w+ failed(?: in [^:]+)?: /

/** The title already starts with the operation; drop the message's own `Seed …` lead-in. */
function seedMessage(line: string) {
  const stripped = line.replace(SEED_FAILED_PREFIX, '')
  return stripped === line
    ? line.replace(/^Seed /, '')
    : stripped
}

/** `operation` starts the title: `<operation> failed: <first message line>`. */
export function errorResultBlock(thrown: unknown, operation: string): ResultBlock {
  const error = adoptForeignError(thrown)
  if (!(error instanceof SidegresError)) {
    const message = describeError(error)
    return {
      status: 'error',
      title: `${operation} failed: ${escapeControl(message.split('\n')[0] ?? '')}`,
      details: [],
    }
  }
  const firstLine = error.message.split('\n')[0] ?? ''
  const message = error.code.startsWith('SEED_')
    ? seedMessage(firstLine)
    : firstLine
  const details = [
    detail('code', error.code),
  ]
  const parsed = failureDetails.safeParse(error.details)
  if (parsed.success) {
    if (parsed.data.phase !== undefined) {
      details.push(detail('phase', escapeControl(parsed.data.phase)))
    }
    if (parsed.data.file !== undefined) {
      details.push(detail('file', escapeControl(parsed.data.file)))
    }
  }
  afterOutputTail(error).forEach((line, index) => {
    details.push(detail(index === 0
      ? 'after'
      : '', escapeControl(line)))
  })
  return {
    status: 'error',
    title: `${operation} failed: ${escapeControl(message)}`,
    details,
    hint: errorHint(error),
  }
}

export function neutralResultBlock(title: string, details: ResultDetail[] = []): ResultBlock {
  return {
    status: 'neutral',
    title,
    details,
  }
}
