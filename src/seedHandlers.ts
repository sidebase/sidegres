import type { ControlHandlers, HandlerContext } from './control/index.ts'
import type { Logger } from './logger.ts'
import type { SeedOperations, SeedResult } from './seed/index.ts'
import { z } from 'zod'
import { SEED_METHODS } from './control/index.ts'
import { SidegresError } from './errors.ts'
import { escapeControl } from './logger.ts'
import { operation, parse } from './transferHandlers.ts'

/** `null` unsets a param; `''` is a value. */
const setValues = z.record(z.string(), z.string().nullable())
const empty = z.strictObject({})

export const seedRunParamsSchema = z.strictObject({
  version: z.string().min(1).optional(),
  expectVersion: z.string().min(1).optional(),
  params: setValues.optional(),
  confirmed: z.boolean(),
  confirmLater: z.boolean().optional(),
  verify: z.boolean().optional(),
})
export const seedRefreshParamsSchema = z.strictObject({
  params: setValues.optional(),
})
export const seedPruneParamsSchema = z.strictObject({
  all: z.boolean().optional(),
})

export const CONFIG_CHANGED_WARNING = 'config changed since start; restart to use the new seed definition'

export interface SeedHandlerOptions {
  /** The config file changed since the server loaded it: operations warn the caller. */
  configChanged?: () => Promise<boolean>
  /** Server terminal: `seed started (cli)` and the result line of operations requested by other shells. */
  logger?: Pick<Logger, 'info' | 'warn'>
}

const RESULT_WORDS: Readonly<Record<SeedResult['operation'], string>> = {
  'seed': 'seeded',
  'seed.refresh': 'refreshed',
  'seed.reset': 'reset to the seeded state',
  'seed.undo': 'restored the data from before the seed',
}

/** `seeded acme/app-testdata v1 in 41s (cli)`. */
export function seedResultLogLine(result: SeedResult) {
  // Undo restored data that did not come from this seed: no label or version.
  const source = result.operation === 'seed.undo'
    ? ''
    : result.version === ''
      ? ` ${escapeControl(result.label)}`
      : ` ${escapeControl(result.label)} ${escapeControl(result.version)}`
  return `${RESULT_WORDS[result.operation]}${source} in ${Math.round(result.durationMs / 1000)}s (cli)`
}

/** `seed.*` control methods backed by the seed service. */
export function seedHandlers(seed: SeedOperations, options: SeedHandlerOptions = {}): ControlHandlers {
  async function warnIfConfigChanged(context: HandlerContext) {
    if (await options.configChanged?.().catch(() => false) === true)
      context.log('warn', CONFIG_CHANGED_WARNING)
  }
  async function logged<T>(name: string, describe: (result: T) => string, fn: () => Promise<T>): Promise<T> {
    const { logger } = options
    logger?.info(`${name} started (cli)`)
    try {
      const result = await fn()
      logger?.info(describe(result))
      return result
    }
    catch (error) {
      // The CLI asks and sends the request again.
      if (error instanceof SidegresError && error.code === 'SEED_DATA_PRESENT') {
        logger?.info(`${name} waiting for confirmation (cli)`)
      }
      else {
        logger?.warn(`${name} failed (cli): ${error instanceof SidegresError
          ? error.code
          : String(error)}`)
      }
      throw error
    }
  }
  return {
    'seed.run': async (params, context) => {
      const { confirmed, confirmLater, version, expectVersion, params: values, verify } = parse(seedRunParamsSchema, 'seed.run', params ?? {})
      await warnIfConfigChanged(context)
      return logged('seed', seedResultLogLine, () => seed.run({
        ...operation(context),
        confirm: confirmed,
        prompt: false,
        ...(confirmLater === undefined
          ? {}
          : { confirmLater }),
        ...(expectVersion === undefined
          ? {}
          : { expectVersion }),
        ...(version === undefined
          ? {}
          : { version }),
        ...(values === undefined
          ? {}
          : { params: values }),
        ...(verify === undefined
          ? {}
          : { verify }),
      }))
    },
    'seed.refresh': async (params, context) => {
      const { params: values } = parse(seedRefreshParamsSchema, 'seed.refresh', params ?? {})
      await warnIfConfigChanged(context)
      return logged('seed refresh', seedResultLogLine, () => seed.refresh({
        ...operation(context),
        ...(values === undefined
          ? {}
          : { params: values }),
      }))
    },
    'seed.reset': async (params, context) => {
      parse(empty, 'seed.reset', params ?? {})
      await warnIfConfigChanged(context)
      return logged('seed reset', seedResultLogLine, () => seed.reset(operation(context)))
    },
    'seed.undo': async (params, context) => {
      parse(empty, 'seed.undo', params ?? {})
      await warnIfConfigChanged(context)
      return logged('seed undo', seedResultLogLine, () => seed.undo(operation(context)))
    },
    'seed.verify': async (params, context) => {
      parse(empty, 'seed.verify', params ?? {})
      await warnIfConfigChanged(context)
      return logged('seed verify', result => `seed verify: ${result.total - result.failed.length} of ${result.total} checks ok (cli)`, () => seed.verify(operation(context)))
    },
    'seed.status': (params, context) => {
      parse(empty, 'seed.status', params ?? {})
      return seed.status(operation(context))
    },
    'seed.prune': (params) => {
      const { all } = parse(seedPruneParamsSchema, 'seed.prune', params ?? {})
      return seed.prune(all === undefined
        ? {}
        : { all })
    },
  }
}

/** `seed.*` control methods for a server without a configured seed. */
export function seedNotConfiguredHandlers(): ControlHandlers {
  async function notConfigured(): Promise<never> {
    throw new SidegresError('SEED_NOT_CONFIGURED', 'No seed is configured for the running server; add seed to its config and restart it')
  }
  return Object.fromEntries(SEED_METHODS.map(method => [method, notConfigured]))
}
