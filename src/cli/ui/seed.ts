import type { SeedResult, SeedStatus, SeedVerifyResult } from '../../seed/index.ts'
import { SCHEMA_CHANGED_NOTE } from '../../seed/schemaChange.ts'
import { escapeControl, formatDuration } from './format.ts'
import { formatBytes } from './progress.ts'

const HEADLINES: Readonly<Record<SeedResult['operation'], string>> = {
  'seed': 'seeded',
  'seed.refresh': 'refreshed',
  'seed.reset': 'reset to the seeded state',
  'seed.undo': 'restored the data from before the seed',
}

function pad(value: number) {
  return String(value).padStart(2, '0')
}

/** Local `YYYY-MM-DD HH:mm`. */
export function formatTimestamp(iso: string) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime()))
    return iso
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatSeconds(ms: number) {
  return `${(ms / 1000).toFixed(1)}s`
}

export function formatValue(value: unknown) {
  if (value === null || value === undefined)
    return '(default)'
  // Release manifests supply defaults: no raw terminal controls.
  return typeof value === 'string'
    ? escapeControl(value)
    : JSON.stringify(value)
}

/** What happens to the replaced data, for the re-seed prompts. */
export function keptAs(memory: boolean) {
  return memory
    ? 'The current data is lost (memory server).'
    : 'Your data is kept as @pre-seed.'
}

/** `key=value` pairs, space-separated: the compact form of menu hints. */
export function paramPairs(params: Record<string, unknown>) {
  return Object.entries(params).map(([key, value]) => `${escapeControl(key)}=${formatValue(value)}`).join(' ')
}

/** `key = value, …`; unset params as `(default)`. */
export function formatParams(params: Record<string, unknown>) {
  return Object.entries(params).map(([key, value]) => `${escapeControl(key)} = ${formatValue(value)}`).join(', ')
}

function sourceLine(label: string, version: string) {
  return version === ''
    ? escapeControl(label)
    : `${escapeControl(label)} ${escapeControl(version)}`
}

/** Result block of `sidegres seed` and its sub-commands. */
export function renderSeedResult(result: SeedResult): string[] {
  // Undo restored data that did not come from this seed: no label or version.
  const source = result.operation === 'seed.undo'
    ? ''
    : ` ${sourceLine(result.label, result.version)}`
  const lines = [
    `${HEADLINES[result.operation]}${source} in ${formatDuration(result.durationMs)}`,
    `  tables      ${result.tableCount.toLocaleString('en-US')}`,
    `  rows        ${result.rowCount.toLocaleString('en-US')}`,
  ]
  if (result.afterDurationMs !== null) {
    const command = result.after === null
      ? ''
      : `${result.after} `
    lines.push(`  after       ${command}(${formatSeconds(result.afterDurationMs)})`)
  }
  if (result.afterChangedSchema)
    lines.push(`  after       ${SCHEMA_CHANGED_NOTE}`)
  if (result.verify !== null)
    lines.push(`  verify      ${result.verify.total - result.verify.failed.length} of ${result.verify.total} checks ok`)
  const params = Object.entries(result.params)
  // Undo removed the seed state; its params no longer apply.
  if (params.length > 0 && result.operation !== 'seed.undo')
    lines.push(`  params      ${params.map(([key, value]) => `${escapeControl(key)}=${formatValue(value)}`).join(' ')}`)
  if (result.fromCache)
    lines.push('  source      from cache')
  if (result.seedSnapshot)
    lines.push('  snapshot    @seed')
  if (result.preSeedSnapshot)
    lines.push('  undo        sidegres seed undo')
  return lines
}

/** `sidegres seed verify`: one line per failing check. */
export function renderSeedVerify(result: SeedVerifyResult): string[] {
  if (result.failed.length === 0)
    return [`${result.total} checks ok`]
  return [
    `verify failed: ${result.failed.length} of ${result.total} checks`,
    ...result.failed.map(row => `  ${escapeControl(row.id)}  ${escapeControl(row.title)}`),
  ]
}

/** Status block of `sidegres seed status`. */
export function renderSeedStatus(status: SeedStatus): string[] {
  const lines = [`seed  ${escapeControl(status.label)}`]
  const state = status.seeded
  if (state === null) {
    lines.push('  not seeded')
  }
  else if (state.live === false) {
    lines.push('  not seeded (data replaced)')
    lines.push(`  last seed   ${state.version === ''
      ? '-'
      : escapeControl(state.version)} from ${formatTimestamp(state.seededAt)} (sidegres seed reset restores it)`)
  }
  else {
    lines.push(`  version     ${state.version === ''
      ? '-'
      : escapeControl(state.version)}${status.newerVersion === null
      ? ''
      : ` (newer: ${escapeControl(status.newerVersion)})`}`)
    lines.push(`  seeded      ${formatTimestamp(state.seededAt)}${state.refreshedAt === null
      ? ''
      : `   refreshed ${formatTimestamp(state.refreshedAt)}`}`)
    lines.push(`  stale       ${status.stale === null
      ? 'unknown'
      : status.stale ? 'yes' : 'no'}`)
    const params = Object.entries(status.params)
    if (params.length > 0)
      lines.push(`  params      ${formatParams(status.params)}`)
    const { refresh, full } = status.paramsChanged
    if (refresh.length > 0)
      lines.push(`  changed     ${refresh.join(', ')} (sidegres seed refresh applies it)`)
    if (full.length > 0)
      lines.push(`  changed     ${full.join(', ')} (needs sidegres seed)`)
  }
  const project = [
    ...status.project.snapshots.map(snapshot => `${snapshot.name} ${formatBytes(snapshot.bytes)}`),
    `files ${formatBytes(status.project.filesBytes)}`,
  ]
  lines.push(`  project     ${project.join(' · ')}`)
  const sources = `${status.cache.sources} ${status.cache.sources === 1
    ? 'source'
    : 'sources'}`
  lines.push(`  cache       ${status.cache.limitBytes === 0
    ? `${formatBytes(status.cache.bytes)}, no limit (${sources})`
    : `${formatBytes(status.cache.bytes)} of ${formatBytes(status.cache.limitBytes)} (${sources})`}`)
  if (status.running !== 'idle')
    lines.push(`  running     ${status.running}`)
  return lines
}
