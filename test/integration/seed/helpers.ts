import type { ManifestSeedOptions } from '../../../src/seed/adapters/manifestSeed.ts'
import type { SeedDefinition } from '../../../src/seed/define.ts'
import type { SeedConfirm } from '../../../src/seed/SeedService.ts'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { z } from 'zod'
import { reconcileAutoCreateExtension } from '../../../src/database/autoCreateExtension.ts'
import { createPGlite, Database } from '../../../src/database/index.ts'
import { MEMORY_DATA_DIR } from '../../../src/defaults.ts'
import { SidegresError } from '../../../src/errors.ts'
import { silentLogger } from '../../../src/logger.ts'
import { localDir } from '../../../src/seed/adapters/localDir.ts'
import { SeedService } from '../../../src/seed/SeedService.ts'
import { TransferService } from '../../../src/transfer/index.ts'
import { tempDirs } from '../home/helpers.ts'

/** Several PGlite boots, swaps and snapshots per test; slow when the whole suite runs in parallel. */
export const HEAVY_TIMEOUT_MS = 120_000
const FIXTURE = join(import.meta.dirname, '../../fixtures/seed/basic')

export const seedDirs = tempDirs('seed-service')

export interface HarnessOptions {
  memory?: boolean
  /** SQL run on the live database before the service starts. */
  initial?: string
  definition?: (seedOptions: ManifestSeedOptions) => SeedDefinition | null
  seedOptions?: ManifestSeedOptions
  confirm?: SeedConfirm
  /** Edits the copied seed folder before the service starts. */
  prepare?: (seedDir: string) => Promise<void>
  extensions?: string[]
  /** Installs the pg_trgm auto-create policy objects; `transfer` also sets the option for replacements. */
  autoCreateExtension?: boolean | 'transfer'
}

const manifestFile = z.looseObject({
  sidegres: z.record(z.string(), z.unknown()),
})

export async function editManifest(seedDir: string, edit: (manifest: z.infer<typeof manifestFile>) => void): Promise<void> {
  const file = join(seedDir, 'manifest.json')
  const manifest = manifestFile.parse(JSON.parse(await readFile(file, 'utf8')))
  delete manifest.assets
  edit(manifest)
  await writeFile(file, JSON.stringify(manifest))
}

export async function harness(options: HarnessOptions = {}) {
  const root = await seedDirs.create('service')
  const configDir = join(root, 'project')
  const seedDir = join(configDir, 'testdata')
  await mkdir(configDir)
  await cp(FIXTURE, seedDir, { recursive: true })
  await options.prepare?.(seedDir)
  const homeDir = join(root, 'home')
  await mkdir(homeDir)
  const dataDir = options.memory === true
    ? MEMORY_DATA_DIR
    : join(homeDir, 'data')
  const extensions = options.extensions ?? []
  const instance = await createPGlite(options.memory === true
    ? { extensions }
    : { dataDir, extensions })
  if (options.autoCreateExtension !== undefined && options.autoCreateExtension !== false)
    await reconcileAutoCreateExtension(instance, true)
  if (options.initial !== undefined)
    await instance.pglite.exec(options.initial)
  const database = new Database(instance, {
    options: { borrowAfterMs: 0, backgroundTasks: false },
    logger: silentLogger,
  })
  const transfer = new TransferService({
    database,
    home: { homeDir, dataDir },
    logger: silentLogger,
    options: {
      extensions,
      synchronousCommit: false,
      ...(options.autoCreateExtension === 'transfer'
        ? { autoCreateExtension: true }
        : {}),
    },
  })
  const seedOptions = options.seedOptions ?? {
    params: { 'demo.target_date': '2026-06-03' },
  }
  const definition = options.definition === undefined
    ? localDir('./testdata', seedOptions)
    : options.definition(seedOptions)
  const logs: string[] = []
  const logger = {
    ...silentLogger,
    info: (message: string) => logs.push(message),
    warn: (message: string) => logs.push(message),
  }
  let tick = 0
  const service = new SeedService({
    transfer,
    definition,
    logger,
    configDir,
    ...(options.confirm === undefined
      ? {}
      : { confirm: options.confirm }),
    clock: () => new Date(Date.UTC(2026, 5, 3, 10, 0, tick++)),
  })
  async function query<T>(sql: string): Promise<T[]> {
    return database.runInternal('transfer', () => database.withInstance(async pglite => (await pglite.query<T>(sql)).rows))
  }
  async function exec(sql: string): Promise<void> {
    await database.runInternal('transfer', () => database.withInstance(async (pglite) => {
      await pglite.exec(sql)
    }))
  }
  async function anchor(): Promise<string | undefined> {
    const rows = await query<{ value: string }>(`SELECT value FROM demo.meta WHERE key = 'anchor_date'`)
    return rows[0]?.value
  }
  async function close() {
    await transfer.close()
    await database.close()
  }
  return {
    root,
    configDir,
    seedDir,
    homeDir,
    dataDir,
    database,
    transfer,
    service,
    logs,
    query,
    exec,
    anchor,
    close,
  }
}

export type Harness = Awaited<ReturnType<typeof harness>>

export async function rejection(promise: Promise<unknown>): Promise<SidegresError> {
  try {
    await promise
  }
  catch (error) {
    if (error instanceof SidegresError)
      return error
    throw error
  }
  throw new Error('expected a rejection')
}
