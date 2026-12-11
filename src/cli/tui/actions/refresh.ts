import type { SeedSummary } from '../../../control/status.ts'
import type { ParamIssue } from '../../../seed/params.ts'
import type { ResultBlock } from '../result.ts'
import type { SeedActionContext } from './context.ts'
import { SidegresError } from '../../../errors.ts'
import { isValidDate } from '../../../seed/manifest.ts'
import { appliedDetailsSchema } from '../../../seed/schemas.ts'
import { escapeControl } from '../../ui/format.ts'
import { formatValue, keptAs, paramPairs } from '../../ui/seed.ts'
import { errorResultBlock, neutralResultBlock, seedResultBlock } from '../result.ts'
import { isShutdown, withPhases } from './context.ts'
import { runSeedAgain } from './seedRun.ts'

/** A refresh param as the status describes it, with the value Enter keeps. */
export type ParamField = NonNullable<SeedSummary['refreshParamFields']>[number] & {
  current: unknown
  isDefault: boolean
}

/** Answers of the form: a value, or `null` = back to the default. Keys left out keep their current value. */
type ParamValues = Record<string, unknown>

const DATE = /^\d{4}-\d{2}-\d{2}$/

/** `YYYY-MM-DD` and a real calendar day; empty (keep) and `-` (default) are fine. */
export function dateError(value: string) {
  const text = value.trim()
  if (text === '' || text === '-')
    return undefined
  if (!DATE.test(text))
    return 'use YYYY-MM-DD'
  return isValidDate(text)
    ? undefined
    : 'not a calendar day'
}

function shown(field: ParamField) {
  return field.isDefault
    ? 'default'
    : formatValue(field.current)
}

function details(field: ParamField) {
  const lines = [`current: ${shown(field)}`]
  if (field.description !== null)
    lines.push(escapeControl(field.description))
  return lines
}

/** The local calendar day as `YYYY-MM-DD`. */
function today() {
  const now = new Date()
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())).toISOString().slice(0, 10)
}

/** `Enter keeps <value> · - default · Esc cancel`. */
function fieldHint(kept: string) {
  return `Enter keeps ${kept} · - default · Esc cancel`
}

/** Empty (untouched) keeps, `-` is the default; anything else is sent, the current value too (it pins an inherited value). */
function textAnswer(answer: string, value: unknown) {
  if (answer === '')
    return {}
  // Always sent: a config `null` suppresses a manifest default; only the override `null` applies it.
  if (answer === '-')
    return { value: null }
  return { value }
}

/** `{}`: keep; `{ value }`: set (`null` = default); `null`: cancelled. */
async function askField(context: SeedActionContext, field: ParamField): Promise<{ value?: unknown } | null> {
  const { session } = context
  const title = escapeControl(field.key)
  switch (field.type) {
    case 'date': {
      // Empty keeps it: the current value is the placeholder; unset shows only an example.
      const current = typeof field.current === 'string' && isValidDate(field.current)
        ? field.current
        : null
      const answer = await session.text({
        title,
        details: [
          ...details(field),
          current === null
            ? `YYYY-MM-DD, e.g. ${today()}`
            : 'YYYY-MM-DD',
        ],
        ...(current === null
          ? {}
          : { placeholder: current }),
        hint: fieldHint(current ?? 'the default'),
        validate: dateError,
      })
      if (answer === null)
        return null
      const value = answer.trim()
      return textAnswer(value, value)
    }
    case 'boolean': {
      const answer = await session.menu<'keep' | 'yes' | 'no' | 'default'>({
        title,
        header: details(field),
        options: [
          {
            value: 'keep',
            label: 'Keep',
            hint: shown(field),
          },
          { value: 'yes', label: 'Yes' },
          { value: 'no', label: 'No' },
          { value: 'default', label: 'Default' },
        ],
        initialValue: 'keep',
        escape: 'cancel',
      })
      if (answer === null)
        return null
      if (answer === 'keep')
        return {}
      if (answer === 'default')
        return { value: null }
      return { value: answer === 'yes' }
    }
    case 'number':
    case 'string': {
      const current = field.current === null || field.current === undefined
        ? null
        : String(field.current)
      const answer = await session.text({
        title,
        details: details(field),
        ...(current === null
          ? {}
          : { placeholder: current }),
        hint: fieldHint(current ?? 'the default'),
        ...(field.type === 'number'
          ? {
              validate: (value: string) => value === '' || value === '-' || (value.trim() !== '' && Number.isFinite(Number(value)))
                ? undefined
                : 'must be a number',
            }
          : {}),
      })
      if (answer === null)
        return null
      return textAnswer(answer, field.type === 'number'
        ? Number(answer)
        : answer)
    }
  }
}

function covers(path: string, key: string) {
  return path === key || path.startsWith(`${key}.`)
}

/** Fields in manifest order with the values Enter keeps (`refreshPreview`, else the summary). */
export async function refreshFields(context: SeedActionContext): Promise<ParamField[]> {
  const { service, summary } = context
  const current = await service.refreshPreview().catch(() => summary.params)
  const typed = summary.refreshParamFields
  return summary.refreshParams.map((key) => {
    const field = typed?.find(entry => entry.key === key)
    const value = current[key] ?? null
    return {
      key,
      type: field?.type ?? 'string',
      description: field?.description ?? null,
      current: value,
      // From the preview, not the last seed: a pending config value is not the default.
      isDefault: value === null,
    }
  })
}

/** Refresh form: one field per param, checked together; only fields with issues are asked again. `null`: cancelled. */
async function askValues(context: SeedActionContext, fields: ParamField[]): Promise<ParamValues | null> {
  const { session, service } = context
  const values: ParamValues = {}
  let pending = fields
  for (;;) {
    for (const field of pending) {
      const answer = await askField(context, field)
      if (answer === null)
        return null
      if ('value' in answer)
        values[field.key] = answer.value
      else
        delete values[field.key]
    }
    const issues: ParamIssue[] = await service.checkRefreshParams({ ...values })
    if (issues.length === 0)
      return values
    session.error(issues.map(issue => issue.path === '(params)' || issue.message.startsWith(`${issue.path}:`)
      ? issue.message
      : `${issue.path}: ${issue.message}`))
    pending = issues.some(issue => issue.path === '(params)')
      ? fields
      : fields.filter(field => issues.some(issue => covers(issue.path, field.key)))
    // Issues outside the refresh params: no answer here fixes them.
    if (pending.length === 0)
      return null
  }
}

function changeLines(fields: ParamField[], values: ParamValues) {
  const changed = fields.filter(field => field.key in values)
  const width = Math.max(0, ...changed.map(field => escapeControl(field.key).length))
  const lines = changed
    .map((field) => {
      const next = values[field.key]
      const change = next === null
        ? field.isDefault
          ? 'default (unchanged)'
          : `${shown(field)} → default`
        : !field.isDefault && formatValue(next) === shown(field)
            ? `${formatValue(next)} (unchanged)`
            : `${shown(field)} → ${formatValue(next)}`
      return `${escapeControl(field.key).padEnd(width)}  ${change}`
    })
  return lines.length === 0
    ? ['no changes: refresh with the current values']
    : lines
}

/** Refresh; on failure show the error and offer seed again with the same values, unless the refresh committed. `null`: nothing more to show. */
async function refreshWithFallback(context: SeedActionContext, values: ParamValues): Promise<ResultBlock | null> {
  const { session, service, signal, summary } = context
  try {
    const result = await withPhases(session, signal, (_phases, options) => service.refresh({
      ...options,
      ...(Object.keys(values).length === 0
        ? {}
        : { params: values }),
    }))
    return seedResultBlock(result)
  }
  catch (error) {
    if (isShutdown(error, signal))
      throw error
    // The error is the result; the fallback choice follows it.
    session.show(errorResultBlock(error, 'Refresh'))
    // Applied: seeding again would drop the refresh. Schema changed: this release fails the same way again.
    if (error instanceof SidegresError && (appliedDetailsSchema.safeParse(error.details).success || error.code === 'SEED_SCHEMA_CHANGED'))
      return null
    const given = Object.keys(values).length === 0
      ? ''
      : ` with ${paramPairs(values)}`
    const choice = await session.menu({
      title: 'Seed again instead?',
      header: [
        // The source resolves again (a local folder is read as it is now); only the version is pinned.
        `Seeds ${summary.version === null || summary.version === ''
          ? 'the source'
          : escapeControl(summary.version)} again${given}`,
        'Changes since the seed are lost',
        keptAs(summary.memory === true).replace(/\.$/, ''),
      ],
      options: [
        { value: 'seed', label: 'Seed again with these values' },
      ],
      escape: 'cancel',
    })
    // Esc: cancelled like every other select; the failure above stays.
    if (choice !== 'seed') {
      return signal.aborted
        ? null
        : neutralResultBlock('Seed cancelled')
    }
    try {
      return await runSeedAgain(context, values, summary.version ?? undefined)
    }
    catch (seedError) {
      if (isShutdown(seedError, signal))
        throw seedError
      // The menu would title it after the refresh.
      return errorResultBlock(seedError, 'Seed')
    }
  }
}

/** `f`: refresh with the current values. */
export function runRefresh(context: SeedActionContext): Promise<ResultBlock | null> {
  return refreshWithFallback(context, {})
}

/** `d`: form, summary, then refresh. */
export async function runRefreshWithValues(context: SeedActionContext): Promise<ResultBlock | null> {
  const { session } = context
  const fields = await refreshFields(context)
  const values = await askValues(context, fields)
  if (values === null)
    return neutralResultBlock('Refresh cancelled')
  const choice = await session.menu({
    title: 'Refresh now?',
    header: changeLines(fields, values),
    options: [
      { value: 'refresh', label: 'Refresh', hint: 'with these values' },
      { value: 'defaults', label: 'Reset values to defaults and refresh', key: 'd' },
    ],
    escape: 'cancel',
  })
  if (choice === 'refresh')
    return refreshWithFallback(context, values)
  if (choice === 'defaults')
    return refreshWithFallback(context, Object.fromEntries(fields.map(field => [field.key, null])))
  return neutralResultBlock('Refresh cancelled')
}
