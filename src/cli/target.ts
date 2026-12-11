import type { RunnerTarget } from './runner.ts'
import process from 'node:process'
import { z } from 'zod'
import { portString, resolveOptionsWithLocation } from '../config/index.ts'
import { SidegresError } from '../errors.ts'

const argsSchema = z.object({
  dir: z.string().optional(),
  dataDir: z.string().optional(),
  config: z.string().optional(),
  extension: z.string().optional(),
  logLevel: z.string().optional(),
  debug: z.boolean().optional(),
})
const addressedPortString = portString.refine(port => port !== 0, 'port 0 is only supported by start')

function parsePort(raw: string, key: string) {
  const result = addressedPortString.safeParse(raw)
  if (!result.success) {
    const message = result.error.issues[0]?.message ?? 'invalid port'
    throw new SidegresError('CONFIG_INVALID', `Invalid settings:\n  ${key}: ${message}`, {
      details: {
        issues: [
          {
            source: key.startsWith('--')
              ? 'flag'
              : 'env',
            key,
            message,
          },
        ],
      },
    })
  }
  return result.data
}

/** Resolves the home directory (flags, environment, config file) and the optional port of the server to address. */
export async function resolveTarget(args: Record<string, unknown>, env: Readonly<Record<string, string | undefined>> = process.env, cwd = process.cwd()): Promise<RunnerTarget & { logLevel: string }> {
  const flagPort = z.string().optional().parse(args.port)
  const envPort = env.SIDEGRES_PORT || undefined
  const port = flagPort !== undefined
    ? parsePort(flagPort, '--port')
    : envPort === undefined
      ? undefined
      : parsePort(envPort, 'SIDEGRES_PORT')
  const target = await resolveOfflineTarget(args, env, cwd)
  return port === undefined
    ? target
    : { ...target, port }
}

export async function resolveOfflineTarget(args: Record<string, unknown>, env: Readonly<Record<string, string | undefined>> = process.env, cwd = process.cwd()): Promise<Omit<RunnerTarget, 'port'> & { logLevel: string }> {
  const parsed = argsSchema.parse({
    dir: args.dir,
    dataDir: args['data-dir'],
    config: args.config,
    extension: args.extension,
    logLevel: args['log-level'],
    debug: args.debug,
  })
  const { options, location } = await resolveOptionsWithLocation({
    flags: {
      dir: parsed.dir,
      dataDir: parsed.dataDir,
      config: parsed.config,
      extension: parsed.extension,
      logLevel: parsed.logLevel,
      debug: parsed.debug,
    },
    env: { ...env, SIDEGRES_PORT: undefined },
    cwd,
  })
  return {
    homeDir: options.homeDir,
    location,
    offline: {
      dir: options.homeDir,
      dataDir: options.dataDir,
      extensions: [...options.extensions],
      autoCreateExtension: options.autoCreateExtension,
      syncCommit: options.synchronousCommit,
      excludeTables: [...options.delta.excludeTables],
      seed: options.seed,
      configDir: options.configDir,
    },
    logLevel: options.logLevel,
  }
}
