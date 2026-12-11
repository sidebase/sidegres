import type { CaptureState, ServerInfo } from '../../home/index.ts'
import type { StatusResult } from '../../index.ts'
import { stripVTControlCharacters } from 'node:util'
import stringWidth from 'fast-string-width'
import { localClockTime } from '../../transfer/files.ts'
import { detailTable, painters } from './banner.ts'
import { escapeControl, formatDuration } from './format.ts'
import { formatParams, formatTimestamp } from './seed.ts'
import { seedSource } from './seedMenu.ts'

export { formatDuration }

const LAST_SQL_CHARS = 150

export function renderCaptureState(state: CaptureState | null) {
  return state === null
    ? 'no capture active'
    : `capturing since ${localClockTime(Date.parse(state.startedAt))} (${state.startedAt})`
}

const TRANSACTION_WORDS: Record<StatusResult['connections'][number]['transactionStatus'], string> = {
  I: 'idle',
  T: 'in transaction',
  E: 'failed transaction',
}

function hostPort(host: string, port: number | null) {
  const address = host.includes(':')
    ? `[${host}]`
    : host
  return port === null
    ? address
    : `${address}:${port}`
}

/** Client-supplied text on one line; control characters escaped, so it cannot drive the terminal. */
function oneLine(text: string) {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > LAST_SQL_CHARS
    ? `${escapeControl(flat.slice(0, LAST_SQL_CHARS))}…`
    : escapeControl(flat)
}

function table(header: readonly string[], rows: ReadonlyArray<readonly string[]>) {
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map(row => row[column]?.length ?? 0)))
  function render(cells: readonly string[]) {
    return `  ${cells.map((cell, column) => column === cells.length - 1
      ? cell
      : cell.padEnd(widths[column] ?? 0)).join('  ')}`.trimEnd()
  }
  return [
    render(header),
    ...rows.map(render),
  ]
}

function lockLine(lock: StatusResult['lock']) {
  const internal = lock.waitingInternal.length > 0
    ? ` (${lock.waitingInternal.join(', ')} waiting)`
    : ''
  if (lock.owner === null) {
    return lock.waiting > 0
      ? `free, ${lock.waiting} waiting${internal}`
      : `free${internal}`
  }
  return `held by ${lock.owner} for ${formatDuration(lock.heldMs)}, ${lock.waiting} waiting${internal}`
}

type SeedSummary = NonNullable<StatusResult['seed']>

const SEED_INDENT = ' '.repeat('  snapshots  '.length)

function seedHead(seed: SeedSummary) {
  const newer = seed.newerVersion === null
    ? ''
    : ` (newer ${escapeControl(seed.newerVersion)})`
  return `${seedSource(seed)}${newer}`
}

/** `phase (elapsed)` of a running seed operation. */
function runningText(running: NonNullable<SeedSummary['running']>, now: number) {
  return `${running.phase} (${formatDuration(Math.max(0, now - Date.parse(running.startedAt)))})`
}

function staleWord(stale: boolean | null) {
  return stale === null
    ? 'unknown'
    : stale ? 'yes' : 'no'
}

/** Status seed block. */
export function renderSeedBlock(seed: SeedSummary, options: { now: number }): string[] {
  const state = seed.startupError !== null
    ? `failed at start: ${seed.startupError.code}`
    : seed.seededAt === null
      ? 'not seeded'
      : seed.detached === true
        ? 'not seeded (data replaced)'
        : seed.sourceChanged === true
          ? 'source changed, run sidegres seed'
          : null
  const lines = [`  seed       ${seedHead(seed)}${state === null || seed.seededAt !== null
    ? ''
    : ` · ${state}`}`]
  if (seed.seededAt !== null && (seed.detached === true || seed.sourceChanged === true)) {
    lines.push(`${SEED_INDENT}${state ?? ''}`)
  }
  else if (seed.seededAt !== null) {
    const refreshed = seed.refreshedAt === null
      ? ''
      : ` · refreshed ${formatTimestamp(seed.refreshedAt)}`
    lines.push(`${SEED_INDENT}seeded ${formatTimestamp(seed.seededAt)}${refreshed} · stale ${staleWord(seed.stale)}`)
    if (Object.keys(seed.params).length > 0)
      lines.push(`${SEED_INDENT}params ${formatParams(seed.params)}`)
    if (seed.startupError !== null)
      lines.push(`${SEED_INDENT}${state ?? ''}`)
  }
  if (seed.running !== null)
    lines.push(`${SEED_INDENT}running: ${runningText(seed.running, options.now)}`)
  return lines
}

/** View V4 (`sidegres status`). Plain lines. */
export function renderInfo(status: StatusResult, options: { now: number }): string[] {
  const { server } = status
  const lines = [
    `sidegres ${server.toolVersion} running  ·  pid ${server.pid}  ·  up ${formatDuration(server.uptimeMs)}`,
    '',
    `  DATABASE_URL         ${status.url}`,
    `  DIRECT_DATABASE_URL  ${status.url}`,
  ]
  if (status.shadowUrl !== null) {
    lines.push(`  SHADOW_DATABASE_URL  ${status.shadowUrl}`)
  }
  lines.push('')
  lines.push(
    `  listening  ${server.hosts.map(host => hostPort(host, server.port)).join(', ')}`,
    `  lock       ${lockLine(status.lock)}`,
    `  capture    ${status.captureProblem !== undefined
      ? `unreadable, ignored: ${status.captureProblem}`
      : status.capture === null
        ? 'none'
        : `active since ${localClockTime(Date.parse(status.capture.startedAt))} (${status.capture.startedAt})`}`,
    `  snapshots  ${status.snapshots.length === 0
      ? 'none'
      : status.snapshots.map(snapshot => snapshot.name).join(', ')}`,
  )
  if (status.seed !== undefined && status.seed !== null) {
    lines.push(...renderSeedBlock(status.seed, { now: options.now }))
  }
  lines.push('', `  connections (${status.connections.length})`)
  if (status.connections.length > 0) {
    lines.push(...table(
      [
        'id',
        'application',
        'database',
        'status',
        'age',
        'last statement',
      ],
      status.connections.map((connection) => {
        const fields = connectionFields(connection, options.now)
        return [
          fields.id,
          fields.application,
          fields.database,
          fields.state,
          fields.age,
          oneLine(connection.lastSql),
        ]
      }),
    ).map(line => `  ${line}`))
  }
  return lines
}

/** Connection cells shared by `sidegres status` and the start screen. */
function connectionFields(connection: StatusResult['connections'][number], now: number) {
  return {
    id: `#${connection.id}`,
    application: oneLine(connection.applicationName) || '-',
    database: oneLine(connection.database),
    state: `${TRANSACTION_WORDS[connection.transactionStatus]}${connection.isBorrowing
      ? ', borrowing'
      : ''}`,
    age: formatDuration(Math.max(0, now - connection.connectedAt)),
  }
}

/** Connections listed in the start screen; more are counted. */
const SCREEN_CONNECTIONS = 5

/**
 * The start screen's status section (a snapshot): uptime and connections always, the rest only when it applies.
 * Same table style as the rows above it.
 */
export function renderStatusRows(status: StatusResult, options: { now: number, columns: number, color: boolean, debug?: boolean }): string[] {
  const { now, columns } = options
  const { dim } = painters(options.color)
  const details: Array<readonly [string, string]> = [
    [
      'uptime',
      formatDuration(status.server.uptimeMs),
    ],
  ]
  if (options.debug === true)
    details.push(['logging', 'debug'])
  const lock = status.lock
  if (lock.owner !== null || lock.waiting > 0 || lock.waitingInternal.length > 0) {
    details.push([
      'lock',
      lockLine(lock),
    ])
  }
  if (status.captureProblem !== undefined)
    details.push(['capture', `unreadable, ignored: ${status.captureProblem}`])
  else if (status.capture !== null)
    details.push(['capture', `active since ${localClockTime(Date.parse(status.capture.startedAt))}`])
  if (status.snapshots.length > 0) {
    details.push([
      'snapshots',
      String(status.snapshots.length),
    ])
  }
  const running = status.seed?.running ?? null
  if (running !== null) {
    details.push([
      'seeding',
      runningText(running, now),
    ])
  }
  details.push([
    'connections',
    String(status.connections.length),
  ])
  const lines = detailTable(details, dim, columns - 2)
  const visible = status.connections.slice(0, SCREEN_CONNECTIONS)
  if (visible.length > 0) {
    const compact = columns < 72
    lines.push(...table(
      compact
        ? ['id', 'application', 'status']
        : [
            'id',
            'application',
            'database',
            'status',
            'age',
          ],
      visible.map((connection) => {
        const fields = connectionFields(connection, now)
        return compact
          ? [fields.id, fields.application, fields.state]
          : [
              fields.id,
              fields.application,
              fields.database,
              fields.state,
              fields.age,
            ]
      }),
    ).map(line => fitWidth(`  ${line}`, columns - 1)))
  }
  if (visible.length < status.connections.length)
    lines.push(`    ${status.connections.length - visible.length} more · sidegres status`)
  return lines
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** Plain text that stays on one terminal line (below `columns` display cells, wide characters count 2), so redrawing in place can count lines. */
export function fitWidth(line: string, columns: number) {
  const text = stripVTControlCharacters(line)
  const width = Math.max(1, columns - 1)
  if (stringWidth(text) <= width) {
    return text
  }
  let result = ''
  let used = 0
  for (const { segment } of graphemes.segment(text)) {
    const cells = stringWidth(segment)
    if (used + cells > width - 1) {
      break
    }
    result += segment
    used += cells
  }
  return `${result}…`
}

/** The home is held by a command working on the data directory directly. */
export function renderBusy(holder: ServerInfo, homeDir: string, now: number) {
  return [`a sidegres command (pid ${holder.pid}) has been working on ${homeDir} for ${formatDuration(Math.max(0, now - Date.parse(holder.startedAt)))}; no server is running`]
}
