import process from 'node:process'
import { join } from 'pathe'
import { createPGlite, Database } from '../../src/database/index.ts'
import { silentLogger } from '../../src/logger.ts'
import { localDir } from '../../src/seed/adapters/localDir.ts'
import { SeedService } from '../../src/seed/SeedService.ts'
import { TransferService } from '../../src/transfer/index.ts'

const AFTER_SCRIPT = 'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 30000)'

/**
 * Runs a full offline seed of `<configDir>/testdata` into `dataDir` and kills itself with SIGKILL at a progress event:
 * `apply`, `after` (its child writes its pid to `<configDir>/after.pid`), `swap`, `@pre-seed` or `@seed` (snapshot).
 */
async function main(homeDir: string, dataDir: string, configDir: string, killAt: string) {
  const instance = await createPGlite({ dataDir })
  const database = new Database(instance, {
    options: { borrowAfterMs: 0, backgroundTasks: false },
    logger: silentLogger,
  })
  const transfer = new TransferService({
    database,
    home: { homeDir, dataDir },
    logger: silentLogger,
    options: { extensions: [], synchronousCommit: false },
  })
  const service = new SeedService({
    transfer,
    definition: localDir('./testdata', {
      params: { 'demo.target_date': '2026-06-03' },
      ...(killAt === 'after'
        ? {
            after: [
              process.execPath,
              '-e',
              AFTER_SCRIPT,
              join(configDir, 'after.pid'),
            ],
          }
        : {}),
    }),
    logger: silentLogger,
    configDir,
  })
  await service.run({
    confirm: true,
    onProgress: (progress) => {
      // `after` ticks (with `done`) only once its command runs.
      const at = progress.phase === 'snapshot'
        ? progress.detail
        : progress.phase === 'after' && progress.done === undefined
          ? 'after-start'
          : progress.phase
      if (at === killAt)
        process.kill(process.pid, 'SIGKILL')
    },
  })
  process.exit(0)
}

const [homeDir, dataDir, configDir, killAt] = process.argv.slice(2)
if (homeDir === undefined || dataDir === undefined || configDir === undefined || killAt === undefined) {
  process.stderr.write('usage: seedChild.ts <homeDir> <dataDir> <configDir> <killAt>\n')
  process.exit(2)
}
main(homeDir, dataDir, configDir, killAt).catch((error: unknown) => {
  process.stderr.write(`${String(error)}\n`)
  process.exit(1)
})
