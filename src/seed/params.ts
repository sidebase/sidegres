import type { ParamsSchema, SeedState } from './define.ts'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { SidegresError } from '../errors.ts'

export type ParamValues = Record<string, unknown>

const pathSegment = z.union([
  z.string(),
  z.number(),
  z.symbol(),
  z.object({
    key: z.union([
      z.string(),
      z.number(),
      z.symbol(),
    ]),
  }),
])

const validationResult = z.union([
  z.object({
    issues: z.array(z.object({
      message: z.string(),
      path: z.array(pathSegment).optional(),
    })),
  }),
  z.object({
    value: z.unknown(),
  }),
])

const objectValue = z.record(z.string(), z.unknown())

export interface ParamIssue {
  path: string
  message: string
}

function paramError(issues: ParamIssue[]): SidegresError {
  return new SidegresError('SEED_PARAM_INVALID', `Invalid seed params:\n${issues.map(issue => `  ${issue.path}: ${issue.message}`).join('\n')}`, {
    details: { issues },
  })
}

function formatPath(path: z.infer<typeof pathSegment>[] | undefined): string {
  if (path === undefined || path.length === 0)
    return '(params)'
  return path.map(segment => typeof segment === 'object'
    ? String(segment.key)
    : String(segment)).join('.')
}

export interface ResolveParamsInput {
  schema?: ParamsSchema
  configValues?: ParamValues
  /** Raw `--set` / API values; `null`/`undefined` removes the key so the schema default applies. */
  overrides?: Record<string, unknown>
}

/** Merges config ← overrides and validates through the Standard Schema interface; defaults come from the schema. */
export async function resolveParams(input: ResolveParamsInput): Promise<ParamValues> {
  const merged: ParamValues = { ...input.configValues }
  for (const [key, value] of Object.entries(input.overrides ?? {})) {
    if (value === null || value === undefined)
      delete merged[key]
    else
      merged[key] = value
  }
  if (input.schema === undefined)
    return assertStorable(merged)

  // A copy: a schema that normalizes in place must not change the caller's raw maps.
  const result = validationResult.safeParse(await input.schema['~standard'].validate(structuredClone(merged)))
  if (!result.success) {
    throw paramError([
      { path: '(params)', message: 'schema returned an invalid validation result' },
    ])
  }
  if ('issues' in result.data) {
    throw paramError(result.data.issues.map(issue => ({
      path: formatPath(issue.path),
      message: issue.message,
    })))
  }
  const value = objectValue.safeParse(result.data.value)
  if (!value.success) {
    throw paramError([
      { path: '(params)', message: 'schema output must be an object' },
    ])
  }
  return assertStorable(value.data)
}

function storable(value: unknown): boolean {
  if (value === undefined)
    return true
  try {
    const json = JSON.stringify(value)
    return json !== undefined && isDeepStrictEqual(JSON.parse(json), value)
  }
  catch {
    return false
  }
}

/** Params go into the seed state and its hash as JSON; a value that does not read back the same fails before anything is replaced. */
export function assertStorable(values: ParamValues): ParamValues {
  const issues = Object.entries(values)
    .filter(([, value]) => !storable(value))
    .map(([key]) => ({ path: key, message: 'value does not survive JSON storage (e.g. a bigint or Date)' }))
  if (issues.length > 0)
    throw paramError(issues)
  return values
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null)
    return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Sorted keys; unset (null or undefined) entries are dropped only at the top level, nested nulls are data. */
function canonical(value: unknown, top: boolean): unknown {
  if (Array.isArray(value))
    return value.map(item => canonical(item, false))
  if (!isPlainObject(value))
    return value
  // `Object.fromEntries` defines keys, so an own `__proto__` stays data.
  return Object.fromEntries(Object.keys(value).sort()
    .filter(key => value[key] !== undefined && !(top && value[key] === null))
    .map(key => [
      key,
      canonical(value[key], false),
    ]))
}

/** A whole params map: unset top-level entries are dropped. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonical(value, true)) ?? 'null'
}

/** One param value: nested nulls are kept; `undefined` and `null` both read `null`. */
function valueJson(value: unknown): string {
  return JSON.stringify(canonical(value, false)) ?? 'null'
}

export function paramsHash(values: ParamValues): string {
  return createHash('sha256').update(canonicalJson(values)).digest('hex')
}

export interface ParamChanges {
  refresh: string[]
  full: string[]
}

export interface ClassifyOptions {
  /** Custom schemas see an explicit top-level `null` and an absent key as different inputs. */
  presence?: boolean
}

export function classifyChanges(stored: ParamValues, next: ParamValues, refreshOn: readonly string[] = [], options: ClassifyOptions = {}): ParamChanges {
  const refreshKeys = new Set(refreshOn)
  const changes: ParamChanges = { refresh: [], full: [] }
  const keys = [
    ...new Set([
      ...Object.keys(stored),
      ...Object.keys(next),
    ]),
  ].sort()
  for (const key of keys) {
    if (sameValue(stored[key], next[key]) && (options.presence !== true || hasConfigValue(stored, key) === hasConfigValue(next, key)))
      continue
    if (refreshKeys.has(key))
      changes.refresh.push(key)
    else
      changes.full.push(key)
  }
  return changes
}

/** Session settings for a release seed; unset params are left out. */
export function toSettings(values: ParamValues): Record<string, string> {
  const settings: Record<string, string> = {}
  for (const [key, value] of Object.entries(values)) {
    if (value === null || value === undefined)
      continue
    settings[key] = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint'
      ? String(value)
      : valueJson(value)
  }
  return settings
}

export interface EffectiveParamsInput {
  state: Pick<SeedState, 'configParams' | 'overrides'> | null
  /** Raw config values (not validated), same shape as `state.configParams`. */
  configValues?: ParamValues
}

export interface EffectiveParams {
  configValues: ParamValues
  /** Raw manual overrides still in force. */
  overrides: ParamValues
}

function sameValue(a: unknown, b: unknown): boolean {
  return valueJson(a) === valueJson(b)
}

function hasConfigValue(values: ParamValues, key: string): boolean {
  return Object.hasOwn(values, key) && values[key] !== undefined
}

/** Raw config comparison: an explicit `null` (skip the default) differs from an absent key (apply it). */
function sameConfigValue(a: ParamValues, b: ParamValues, key: string): boolean {
  const present = hasConfigValue(a, key)
  return present === hasConfigValue(b, key) && (!present || sameValue(a[key], b[key]))
}

/**
 * An override stays until the config value for its key differs from `state.configParams`.
 * Feed the result to `resolveParams` with the current schema, so defaults are always fresh.
 */
export function effectiveParams(input: EffectiveParamsInput): EffectiveParams {
  const configValues = { ...input.configValues }
  if (input.state === null)
    return { configValues, overrides: {} }
  const overrides: ParamValues = {}
  for (const [key, value] of Object.entries(input.state.overrides)) {
    if (sameConfigValue(configValues, input.state.configParams, key))
      overrides[key] = value
  }
  return { configValues, overrides }
}

/** Adds new manual overrides to those still in force; later values win. */
export function mergeOverrides(current: ParamValues, next: ParamValues): ParamValues {
  return {
    ...current,
    ...next,
  }
}
