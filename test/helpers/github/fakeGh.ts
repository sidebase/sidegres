import type { FakeReleases } from './fixtures.ts'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { delimiter, join } from 'pathe'

const MAIN = fileURLToPath(new URL('./ghMain.ts', import.meta.url))

/** `hang`: `gh api` never answers, a download writes half the asset and stalls. `unavailable`: GitHub answers 503. */
export type FakeGhMode = 'ok' | 'auth' | 'offline' | 'hang' | 'unavailable'

export interface FakeGh {
  /** Environment with the fake `gh` first on `PATH`. */
  env: (mode?: FakeGhMode) => NodeJS.ProcessEnv
  /** Environment whose `PATH` holds no `gh`. */
  missingEnv: () => NodeJS.ProcessEnv
  log: string
}

/** Writes a `gh` wrapper (POSIX shell) that runs `ghMain.ts` with this node binary. */
export async function createFakeGh(dir: string, releases: FakeReleases): Promise<FakeGh> {
  const bin = join(dir, 'bin')
  const empty = join(dir, 'empty')
  await mkdir(bin, { recursive: true })
  await mkdir(empty, { recursive: true })
  const data = join(dir, 'releases.json')
  const log = join(dir, 'gh.log')
  await writeFile(data, JSON.stringify(releases))
  const script = join(bin, 'gh')
  await writeFile(script, `#!/bin/sh\nexec "${process.execPath}" "${MAIN}" "$@"\n`)
  await chmod(script, 0o755)
  const base = { ...process.env, FAKE_GH_DATA: data, FAKE_GH_LOG: log }
  return {
    log,
    env: (mode = 'ok') => ({ ...base, FAKE_GH_MODE: mode, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` }),
    missingEnv: () => ({ ...base, PATH: empty }),
  }
}
