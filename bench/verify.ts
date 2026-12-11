import type { BenchSample, RecordSample } from './verify/performance.ts'
import type { Scope } from './verify/process.ts'
import type { ControlDrift } from './verify/report.ts'
import type { Target, TargetSpec } from './verify/targets.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import process from 'node:process'
import { parseArgs } from 'node:util'
import { join, resolve } from 'pathe'
import { z } from 'zod'
import { crash } from './verify/crash.ts'
import { fixture, fixtureSource } from './verify/fixture.ts'
import { bench, mixedLoad, recordTime, targetIdentity } from './verify/performance.ts'
import { createScope } from './verify/process.ts'
import { assessSoakMemory, compatibleDockerControls, findings, missingMeasurements, readBaseline, SOAK_SECONDS, summarize, table } from './verify/report.ts'
import { baseEnv, openTarget, root } from './verify/targets.ts'
import { deploy, deployment, devWorkflow, legacyExtensionWorkflow } from './verify/workflow.ts'

const usage = `Usage: node bench/verify.ts <smoke|full|soak> [options]
  --target sidegres|sidegres-sync|docker:18|docker:17|docker:18:sync|url:LABEL:ENV
  --stage workflow|prisma|performance|recovery  Run specific stages for diagnosis
  --baseline PATH | --record-baseline         Full run only
  --sidegres-bin PATH                          Built CLI (default dist/cli/main.mjs)
  --auto-create-extension                      Enable pg_trgm policy on managed Sidegres targets
  --loops N                                    Operations per worker per measured case
  --seed N                                     Reproduce crash timing
  --soak-seconds N --crash-rounds N             Override soak length and kill count
  --prisma-docker                              Run existing Prisma matrix in node:24
`
const profileSchema = z.enum(['smoke', 'full', 'soak'])
const stageSchema = z.enum([
  'workflow',
  'prisma',
  'performance',
  'recovery',
])
const positive = z.coerce.number().int().positive()
const DEFAULT_SEED = 9173

function options(scope: Scope) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      'target': { type: 'string', multiple: true },
      'stage': { type: 'string', multiple: true },
      'baseline': { type: 'string' },
      'record-baseline': { type: 'boolean' },
      'sidegres-bin': { type: 'string' },
      'auto-create-extension': { type: 'boolean' },
      'prisma-docker': { type: 'boolean' },
      'soak-seconds': { type: 'string' },
      'crash-rounds': { type: 'string' },
      'loops': { type: 'string' },
      'seed': { type: 'string' },
    },
  })
  if (positionals.length !== 1) {
    throw new Error(usage)
  }
  const profile = profileSchema.parse(positionals[0])
  const binary = resolve(values['sidegres-bin'] ?? join(root, 'dist/cli/main.mjs'))
  const autoCreateExtension = values['auto-create-extension'] === true
  function target(value: string): TargetSpec {
    if (value === 'sidegres' || value === 'sidegres-sync') {
      return {
        label: value,
        kind: 'sidegres',
        binary,
        autoCreateExtension,
        sync: value.endsWith('-sync'),
      }
    }
    const docker = /^docker:(17|18)(:sync)?$/.exec(value)
    if (docker) {
      const sync = docker[2] !== undefined
      return {
        label: `docker${docker[1]}${sync ? '-sync' : ''}`,
        kind: 'docker',
        image: `postgres:${docker[1]}`,
        sync,
      }
    }
    const external = /^url:([\da-z][\da-z-]{0,39}):([A-Z_][\dA-Z_]*)$/.exec(value)
    if (external?.[1] && external[2]) {
      const input = process.env[external[2]]
      if (!input) {
        throw new Error(`Missing target URL in ${external[2]}`)
      }
      const url = new URL(input)
      if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.username === '') {
        throw new Error(`${external[2]} must supply a PostgreSQL URL with an explicit user`)
      }
      scope.hide(input)
      scope.hide(url.password)
      scope.hide(decodeURIComponent(url.password))
      return {
        label: `external-${external[1]}`,
        kind: 'url',
        url: input,
        sync: false,
      }
    }
    throw new Error('Unknown target syntax. See --help.')
  }
  const defaults = profile === 'smoke'
    ? ['sidegres', 'docker:18:sync']
    : profile === 'full'
      ? [
          'sidegres',
          'docker:18',
          'sidegres-sync',
          'docker:18:sync',
          'docker:17',
        ]
      : ['sidegres', 'sidegres-sync', 'docker:18:sync']
  const targets = (values.target ?? defaults).map(target)
  const stages = stageSchema.array().parse(values.stage ?? (profile === 'soak'
    ? ['recovery']
    : [
        'workflow',
        'prisma',
        'performance',
        'recovery',
      ]))
  assert.ok(!stages.includes('recovery') || targets.some(target => target.kind !== 'url'), 'Recovery requires a managed Sidegres or Docker target')
  assert.equal(new Set(targets.map(item => item.label)).size, targets.length, 'Duplicate target')
  assert.ok(!(values.baseline && values['record-baseline']), 'Choose a baseline or record a new one')
  assert.ok(!(values.baseline || values['record-baseline']) || (profile === 'full' && values.stage === undefined && values.target === undefined), 'Baselines require the complete full profile')
  assert.ok(!values['soak-seconds'] || profile === 'soak', '--soak-seconds requires soak')
  return {
    profile,
    targets,
    stages,
    binary,
    autoCreateExtension,
    loops: positive.parse(values.loops ?? (profile === 'smoke'
      ? 2
      : 20)),
    seed: z.coerce.number().int().min(0).max(0xFFFF_FFFF).parse(values.seed ?? DEFAULT_SEED),
    seconds: positive.parse(values['soak-seconds'] ?? SOAK_SECONDS),
    rounds: positive.parse(values['crash-rounds'] ?? (profile === 'soak'
      ? 20
      : profile === 'full'
        ? 2
        : 1)),
    baseline: values.baseline,
    recording: values['record-baseline'] === true,
    prismaDocker: values['prisma-docker'] === true,
    diagnostic: values.stage !== undefined || values.target !== undefined || values['crash-rounds'] !== undefined
      || values['soak-seconds'] !== undefined || values.loops !== undefined,
  }
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write(usage)
    return
  }
  const resultsRoot = join(root, 'bench/results')
  await mkdir(resultsRoot, { recursive: true })
  const results = await mkdtemp(join(resultsRoot, `verify-${new Date().toISOString().slice(0, 10)}-`))
  const scope = createScope(results)
  const tmpRoot = join(root, 'test/.tmp')
  await mkdir(tmpRoot, { recursive: true })
  const work = await mkdtemp(join(tmpRoot, 'verify-'))
  const loadBefore = os.loadavg()
  const samples: BenchSample[] = []
  const errors: string[] = []
  const performanceFindings: string[][] = []
  const performanceControlDrift: Array<ControlDrift & { batch: number, key: string }> = []
  const performanceLoad: Record<string, { before: number[], after: number[] }> = {}
  const stages: { name: string, ok: boolean, ms: number }[] = []
  const identities = new Map<string, ReturnType<typeof targetIdentity>>()
  const resources: Record<string, unknown> = {}
  const soakMemory: Record<string, Exclude<ReturnType<typeof assessSoakMemory>, undefined>> = {}
  const recoveries: Record<string, unknown> = {}
  let configuration: ReturnType<typeof options> | undefined
  let fingerprint = ''
  let binaryHash: string | undefined
  let revision: string | undefined
  let experimental: 'pass' | 'fail' | 'skipped' = 'skipped'
  let baseline: Awaited<ReturnType<typeof readBaseline>> | undefined
  let id = 0

  function record(target: string, batch = 0): RecordSample {
    return (name, metric, pool) => samples.push({
      batch,
      target,
      name,
      metric,
      pool: pool ?? null,
    })
  }

  async function step(name: string, run: () => Promise<unknown>) {
    scope.signal.throwIfAborted()
    process.stdout.write(`${name} ...\n`)
    const start = performance.now()
    try {
      await run()
      stages.push({ name, ok: true, ms: performance.now() - start })
    }
    catch (error) {
      const message = scope.redact(error instanceof Error
        ? error.message
        : String(error))
      errors.push(`${name}: ${message}`)
      stages.push({ name, ok: false, ms: performance.now() - start })
      process.stderr.write(`${name}: ${message}\n`)
    }
  }

  async function withTarget<T>(spec: TargetSpec, run: (target: Target) => Promise<T>) {
    const label = `${spec.label}-${++id}`
    const target = await openTarget(scope, spec, join(work, label), label)
    try {
      const identity = targetIdentity(target)
      const prior = identities.get(spec.label)
      if (prior !== undefined) {
        assert.deepEqual(identity, prior, 'Target changed during benchmark')
      }
      identities.set(spec.label, identity)
      const value = await run(target)
      await target.inspect()
      return value
    }
    finally {
      await target.dispose()
    }
  }

  const machine = {
    platform: os.platform(),
    kernel: os.release(),
    arch: os.arch(),
    cpu: os.cpus()[0]?.model,
    cores: os.cpus().length,
    memory: os.totalmem(),
    node: process.version,
  }
  try {
    const opts = options(scope)
    configuration = opts
    fingerprint = createHash('sha256').update(JSON.stringify([
      os.hostname(),
      machine,
    ])).digest('hex')
    if (opts.baseline) {
      baseline = await readBaseline(opts.baseline, fingerprint, opts.loops, opts.targets)
    }
    revision = (await scope.command('git-revision', 'git', ['rev-parse', 'HEAD'], { cwd: root })).trim()
    if (opts.targets.some(target => target.kind === 'sidegres') || opts.stages.includes('workflow') || opts.stages.includes('prisma')) {
      binaryHash = createHash('sha256').update(await readFile(opts.binary)).digest('hex')
    }

    if (opts.stages.includes('prisma')) {
      await step('required Prisma 6 and 7 fixtures', () => scope.command('prisma-matrix', process.execPath, [
        'test/prisma/run.ts',
        '--only',
        'v6-engine,v6-adapter,v7',
        '--sidegres-bin',
        opts.binary,
        '--log-dir',
        join(results, 'prisma-matrix'),
        ...(opts.autoCreateExtension
          ? ['--auto-create-extension']
          : []),
        ...(opts.prismaDocker
          ? ['--docker']
          : []),
      ], { cwd: root, env: baseEnv }, 45 * 60_000))
      try {
        const result = await scope.command('prisma-v8', process.execPath, [
          'test/prisma/run.ts',
          '--only',
          'v8',
          '--sidegres-bin',
          opts.binary,
          '--log-dir',
          join(results, 'prisma-v8'),
          ...(opts.prismaDocker
            ? ['--docker']
            : []),
        ], { cwd: root, env: baseEnv }, 20 * 60_000)
        experimental = result.includes('1/1 fixtures ok')
          ? 'pass'
          : 'fail'
      }
      catch (error) {
        scope.signal.throwIfAborted()
        experimental = 'fail'
        process.stderr.write(`Experimental Prisma 8: ${scope.redact(String(error))}\n`)
      }
      process.stdout.write(`Experimental Prisma 8: ${experimental}\n`)
    }

    if (opts.stages.some(stage => stage !== 'prisma')) {
      await access(join(fixtureSource, 'node_modules/.modules.yaml')).catch(() => {
        throw new Error('Install the Nuxt fixture first with pnpm --dir test/prisma/nuxt install --frozen-lockfile')
      })
      const appFixture = await fixture(scope, join(work, 'app'), opts.prismaDocker)

      if (opts.stages.includes('performance')) {
        async function batch(number: number, repeats: number) {
          for (let iteration = 0; iteration <= repeats; iteration++) {
            const targets = iteration % 2 === 0
              ? opts.targets
              : opts.targets.toReversed()
            for (const spec of targets) {
              const label = `batch-${number}-run-${iteration}-${spec.label}`
              const before = os.loadavg()
              await step(label, () => withTarget(spec, async (server) => {
                const save = iteration === 0 && opts.profile === 'full'
                  ? () => {}
                  : record(spec.label, number)
                resources[label] = await bench(scope, appFixture, server, label, opts.loops, save)
              }))
              performanceLoad[label] = {
                before,
                after: os.loadavg(),
              }
            }
          }
        }
        const repeats = opts.profile === 'smoke'
          ? 0
          : 5
        const baselineSummary = baseline && summarize(baseline.samples)
        function assess(batchNumber: number) {
          const measured = samples.filter(sample => sample.batch === batchNumber)
          errors.push(...missingMeasurements(measured, opts.targets, opts.loops, repeats || 1))
          const controls = baseline && compatibleDockerControls(identities.values(), baseline.targets)
          const assessment = findings(summarize(measured), baselineSummary, controls)
          performanceFindings.push(assessment.map(item => item.message))
          for (const { key, controlDrift } of assessment) {
            if (controlDrift) {
              performanceControlDrift.push({ batch: batchNumber, key, ...controlDrift })
            }
          }
          return assessment
        }
        await batch(1, repeats)
        const first = assess(1)
        if (opts.profile === 'full' && first.length > 0 && errors.length === 0) {
          process.stdout.write('Confirming performance findings in a second batch\n')
          await batch(2, 5)
          const confirmed = assess(2)
          const firstKeys = new Set(first.map(item => item.key))
          errors.push(...confirmed.filter(item => firstKeys.has(item.key)).map(item => item.message))
        }
      }

      if (opts.stages.includes('recovery')) {
        for (const spec of opts.targets.filter(target => target.kind !== 'url')) {
          await step(`${spec.label} recovery`, () => withTarget(spec, async (server) => {
            await deploy(appFixture, server, `${spec.label}-recovery`)
            await appFixture.seed(`${spec.label}-recovery`, server)
            if (opts.profile === 'soak') {
              const app = await appFixture.app(`${spec.label}-soak`, server, 10)
              try {
                const load = await mixedLoad(scope, app, server, spec.kind === 'docker'
                  ? Math.min(120, opts.seconds)
                  : opts.seconds)
                resources[`${spec.label}-soak`] = load
                const memory = assessSoakMemory(spec.kind, opts.seconds, load.resources)
                if (memory !== undefined) {
                  soakMemory[spec.label] = memory
                }
                if (memory?.overBudget) {
                  errors.push(`${spec.label} soak RSS grew from ${memory.warmedRssMiB.toFixed(0)} to ${memory.endingRssMiB.toFixed(0)} MiB, exceeding the fixture budget (+512 MiB and +50%)`)
                }
              }
              finally {
                await app.stop()
              }
            }
            const recovery = await crash(scope, appFixture, server, spec.label, spec.kind === 'docker'
              ? Math.min(opts.rounds, 3)
              : opts.rounds, opts.seed, results)
            recoveries[spec.label] = recovery
            for (const sample of recovery) {
              recordTime(record(spec.label))('crash_recovery', sample.recoveredMs)
            }
          }))
        }
      }

      if (opts.stages.includes('workflow')) {
        let migration: string | undefined
        const sidegres: TargetSpec = {
          label: 'sidegres-dev',
          kind: 'sidegres',
          sync: true,
          useDiskCommitDefault: true,
          binary: opts.binary,
          autoCreateExtension: opts.autoCreateExtension,
        }
        await step('Nuxt dev on Sidegres', () => withTarget(sidegres, async (server) => {
          await devWorkflow(scope, appFixture, server, recordTime(record(sidegres.label)), path => migration = path)
        }))
        if (migration === undefined) {
          errors.push('Deployment rehearsal blocked by the Sidegres development workflow')
        }
        else {
          const migrationDir = migration
          let built = false
          await step('Nuxt typecheck and production build', async () => {
            await appFixture.generate()
            await appFixture.typecheck()
            await appFixture.build()
            built = true
          })
          if (built) {
            const docker: TargetSpec = {
              label: 'docker18-sync',
              kind: 'docker',
              sync: true,
              image: 'postgres:18',
            }
            for (const seeded of [false, true]) {
              const name = seeded ? 'postgres18-deploy-seeded' : 'postgres18-deploy-empty'
              await step(name, () => withTarget(docker, server => deployment(appFixture, server, migrationDir, seeded, recordTime(record('deployment')))))
            }
          }
        }
        await step('Legacy migration-owned pg_trgm', () => withTarget({
          ...sidegres,
          label: 'sidegres-legacy',
          autoCreateExtension: false,
        }, server => legacyExtensionWorkflow(appFixture, server)))
      }
    }

    const workflowAndRecovery = summarize(samples.filter(sample => sample.batch === 0))
    errors.push(...findings(workflowAndRecovery).map(item => item.message))
    if (opts.profile === 'full' && opts.stages.includes('performance') && !opts.baseline && !opts.recording && !opts.diagnostic) {
      errors.push('Provide a passing --baseline or use --record-baseline to collect a reference')
    }
  }
  catch (error) {
    errors.push(scope.redact(error instanceof Error
      ? error.message
      : String(error)))
  }
  finally {
    await scope.close()
  }

  const summary = summarize(samples)
  const comparison = table(summary, new Map([
    ...identities.values(),
  ].map(item => [item.label, item.sync]))) + (performanceControlDrift.length > 0
    ? '\nDocker controls also slowed in some measurements. See `performanceControlDrift` in [report.json](report.json).\n'
    : '')
  const report = {
    format: 1,
    profile: configuration?.profile,
    fingerprint,
    machine,
    revision,
    binaryHash,
    autoCreateExtension: configuration?.autoCreateExtension,
    loadBefore,
    loadAfter: os.loadavg(),
    loops: configuration?.loops,
    seed: configuration?.seed,
    diagnostic: configuration?.diagnostic,
    elapsedSoakSeconds: configuration?.profile === 'soak'
      ? configuration.seconds
      : undefined,
    errors,
    experimentalPrisma8: experimental,
    performanceFindings,
    performanceControlDrift,
    performanceLoad,
    stages,
    targets: [
      ...identities.values(),
    ],
    resources,
    soakMemory,
    recoveries,
    summary,
    samples,
  }
  await writeFile(join(results, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
  await writeFile(join(results, 'comparison.md'), comparison)
  if (errors.length === 0) {
    await rm(work, { recursive: true, force: true })
  }
  else {
    process.stderr.write(`${errors.join('\n')}\nWork retained at ${work}\n`)
  }
  process.stdout.write(`${comparison}\nResults: ${results}\n`)
  process.exitCode = errors.length > 0
    ? 1
    : 0
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error
    ? error.message
    : String(error)}\n`)
  process.exitCode = 1
})
