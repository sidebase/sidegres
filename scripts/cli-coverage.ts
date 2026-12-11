import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, relative, resolve } from 'pathe'
import { z } from 'zod'

const root = resolve(import.meta.dirname, '..')
const parent = join(root, 'coverage/cli')
await mkdir(parent, { recursive: true })
const directory = await mkdtemp(join(parent, 'run-'))
const result = spawnSync(process.execPath, [
  join(root, 'node_modules/vitest/vitest.mjs'),
  'run',
  '--project',
  'integration',
  'test/integration/cli',
  ...process.argv.slice(2),
], {
  cwd: root,
  env: { ...process.env, SIDEGRES_TEST_CLI_COVERAGE_DIR: directory, SIDEGRES_TEST_REQUIRE_EXECUTED: '1' },
  stdio: 'inherit',
})
if (result.error) {
  throw result.error
}
if (result.status !== 0) {
  process.exit(result.status ?? 1)
}

const cli = await realpath(resolve(process.env.SIDEGRES_TEST_CLI || join(root, 'dist/cli/main.mjs')))
const dist = dirname(dirname(cli))
const distUrl = pathToFileURL(`${dist}/`).href
const cliUrl = pathToFileURL(cli).href
const fileSchema = z.object({
  result: z.array(z.object({
    url: z.string(),
  })),
})
const modules = new Set<string>()
let cliProcesses = 0
for (const file of (await readdir(directory)).filter(name => /^coverage-\d+-.+\.json$/.test(name))) {
  const { result: scripts } = fileSchema.parse(JSON.parse(await readFile(join(directory, file), 'utf8')))
  if (!scripts.some(script => script.url === cliUrl)) {
    continue
  }
  cliProcesses++
  for (const { url } of scripts) {
    if (url.startsWith(distUrl)) {
      modules.add(relative(dist, fileURLToPath(url)))
    }
  }
}
if (cliProcesses === 0) {
  throw new Error(`No packaged CLI processes recorded coverage in ${directory}`)
}
const summary = {
  cliProcesses,
  observedModules: [...modules].sort(),
}
await writeFile(join(directory, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
process.stdout.write(`${cliProcesses} CLI coverage records across ${modules.size} built modules in ${directory}\n`)
