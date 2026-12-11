import type { SeedDefinition } from '../define.ts'
import type { ManifestSeedOptions } from './manifestSeed.ts'
import { stat } from 'node:fs/promises'
import { isAbsolute, normalize, resolve } from 'pathe'
import { SidegresError } from '../../errors.ts'
import { manifestSeed } from './manifestSeed.ts'

export type LocalDirOptions = ManifestSeedOptions

/** A seed folder with a `manifest.json`; relative paths resolve against the config directory. */
export function localDir(path: string, options?: LocalDirOptions): SeedDefinition {
  if (typeof path !== 'string' || path.trim() === '') {
    throw new SidegresError('CONFIG_INVALID', 'Invalid seed definition:\n  localDir: path must be a non-empty string', {
      details: {
        issues: [
          { key: 'path', message: 'must be a non-empty string' },
        ],
      },
    })
  }
  const normalized = normalize(path)
  return manifestSeed({
    label: `local:${path}`,
    sourceId: `dir:${normalized}`,
    options,
    async locate(ctx) {
      const dir = isAbsolute(normalized)
        ? normalized
        : resolve(ctx.configDir, normalized)
      const info = await stat(dir).catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
          return null
        throw new SidegresError('SEED_SOURCE_UNAVAILABLE', `Seed directory ${dir} cannot be read: ${error instanceof Error
          ? error.message
          : String(error)}`, {
          details: { dir },
          cause: error,
        })
      })
      if (info === null || !info.isDirectory()) {
        throw new SidegresError('SEED_SOURCE_UNAVAILABLE', `Seed directory ${dir} does not exist`, {
          details: { dir },
        })
      }
      return { dir, version: 'local', requireAssets: false }
    },
  })
}
