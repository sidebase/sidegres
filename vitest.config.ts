import type { Reporter } from 'vitest/node'
import { Buffer } from 'node:buffer'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'pathe'
import { defineConfig } from 'vitest/config'

/**
 * Memory-mode homes, the per-port registry and control sockets live in `os.tmpdir()`; keep them inside the repo,
 * unless the repo path is so long that `<TMPDIR>/sidegres/<12 hex>.sock` would exceed the socket path limit.
 */
const REPO_TMP_PREFIX = fileURLToPath(new URL('./test/.tmp/os-', import.meta.url))
const SOCKET_SUFFIX_BYTES = '/sidegres/000000000000.sock'.length
/** The machine's temp directory, for tests that nest their own TMPDIR one level deeper. */
const SYSTEM_TMPDIR = tmpdir()
const TMP_PREFIX = Buffer.byteLength(REPO_TMP_PREFIX) + 6 + SOCKET_SUFFIX_BYTES <= 103
  ? REPO_TMP_PREFIX
  : join(SYSTEM_TMPDIR, 'sidegres-test-')
mkdirSync(dirname(TMP_PREFIX), { recursive: true })
const TMPDIR = mkdtempSync(TMP_PREFIX)
process.once('exit', () => rmSync(TMPDIR, { recursive: true, force: true }))
const testEnv = {
  TMPDIR,
  TEMP: TMPDIR,
  TMP: TMPDIR,
  SIDEGRES_TEST_SYSTEM_TMPDIR: SYSTEM_TMPDIR,
  /** Keeps the per-user seed cache out of tests (spawned CLIs drop `SIDEGRES_*`, not this). */
  XDG_CACHE_HOME: join(TMPDIR, 'xdg-cache'),
  /** Empty = unset: the developer's cache settings must not reach in-process tests. */
  SIDEGRES_SEED_CACHE_DIR: '',
  SIDEGRES_SEED_CACHE_MAX: '',
  SIDEGRES_SEED_CACHE_MAX_AGE_DAYS: '',
  /** No release checks against GitHub from servers started by tests (spawned CLIs keep it). */
  SIDEGRES_SEED_UPDATE_CHECK: '0',
}

/** `--tags-filter network` / `--tagsFilter network` (or `=network`) on the command line, without negation. */
function networkTagRequested(argv: string[]) {
  return argv.some((arg, index) => {
    const option = /^--(?:tags-filter|tagsFilter)(?:=(.*))?$/.exec(arg)
    const value = option?.[1] ?? (/^--(?:tags-filter|tagsFilter)$/.test(argv[index - 1] ?? '')
      ? arg
      : null)
    return value !== null && /(?:^|[^!\w])network\b/.test(value)
  })
}
const RUN_NETWORK_TESTS = process.env.SIDEGRES_TEST_NETWORK === '1' || networkTagRequested(process.argv)
const networkCases = [
  'dumps a Postgres 16 directory through the old PGlite and restores it',
  'upgrades a Postgres 17 data directory with the WASM pg_dump',
  'upgrades a Postgres 16 directory so start works again',
  'upgrades a Postgres 17 directory so start works again',
]

const requireExecutedTests: Reporter = {
  onTestRunEnd(modules, _errors, reason) {
    if (reason !== 'passed') {
      return
    }
    const passed = new Set(modules.flatMap(module => Array.from(module.children.allTests('passed'), test => test.name)))
    if (passed.size === 0) {
      process.stderr.write('No tests executed in this required suite.\n')
      process.exitCode = 1
    }
    if (RUN_NETWORK_TESTS) {
      for (const name of networkCases) {
        if (!passed.has(name)) {
          process.stderr.write(`Required upgrade case did not pass: ${name}\n`)
          process.exitCode = 1
        }
      }
    }
  },
}

export default defineConfig({
  test: {
    reporters: process.env.SIDEGRES_TEST_REQUIRE_EXECUTED === '1'
      ? ['default', requireExecutedTests]
      : ['default'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts', 'src/**/*.mjs'],
      exclude: ['src/**/*.d.ts'],
      reporter: ['text', 'json-summary', 'html'],
      reportsDirectory: 'coverage/source',
    },
    projects: [
      {
        test: {
          name: 'unit',
          include: ['test/unit/**/*.test.ts'],
          testTimeout: 15_000,
          env: testEnv,
        },
      },
      {
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          globalSetup: ['./test/globalSetup.ts'],
          // In-process servers need the stack the CLI re-executes itself with (src/cli/stack.ts).
          execArgv: ['--stack-size=4000'],
          tags: [
            {
              name: 'network',
              description: 'Needs internet access (npm registry, GitHub); runs only with --tags-filter network (pnpm test:network) or SIDEGRES_TEST_NETWORK=1',
              skip: !RUN_NETWORK_TESTS,
              timeout: 300_000,
            },
          ],
          testTimeout: 30_000,
          hookTimeout: 30_000,
          env: testEnv,
        },
      },
    ],
  },
})
