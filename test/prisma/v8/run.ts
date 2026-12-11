import type { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { z } from 'zod'

/**
 * Experimental Prisma 8 RC scenario. Works on a copy of this fixture in `test/.tmp/prisma-v8`,
 * because the contract change and the migrations it plans modify the project.
 */

const CLI_TIMEOUT_MS = 180_000
const ADDED_COLUMN = '  views     Int                @default(0)\n'
const ANCHOR = '  content   String?\n'

const here = import.meta.dirname
const work = join(here, '..', '..', '.tmp', 'prisma-v8')

const packageSchema = z.object({
  version: z.string(),
})
const prismaVersion = packageSchema.parse(JSON.parse(readFileSync(join(here, 'node_modules', 'prisma', 'package.json'), 'utf8'))).version
const label = `prisma 8 experimental (Prisma 8 RC ${prismaVersion})`

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) {
  process.stderr.write(`${label}: DATABASE_URL is required\n`)
  process.exit(2)
}

const env = {
  ...process.env,
  DATABASE_URL: databaseUrl,
  DO_NOT_TRACK: '1',
  PRISMA_DISABLE_TELEMETRY: '1',
  // `db migrate` advances its `db` ref only outside CI.
  CI: 'false',
}

class StepFailure extends Error {}

function log(line: string) {
  process.stdout.write(`${line}\n`)
}

function describe(error: unknown) {
  const text = error instanceof Error
    ? error.message
    : String(error)
  return text.trim().split('\n').slice(-6).join(' | ')
}

function run(command: string, args: string[], display = command) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: work,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), CLI_TIMEOUT_MS)
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString()
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (code === 0) {
        resolve(output)
      }
      else {
        reject(new StepFailure(`${display} ${args.join(' ')} exited with ${code ?? signal}: ${output}`))
      }
    })
  })
}

function prisma(...args: string[]) {
  return run(join(here, 'node_modules', '.bin', 'prisma'), args, 'prisma')
}

function prepareWorkCopy() {
  rmSync(work, { recursive: true, force: true })
  mkdirSync(work, { recursive: true })
  for (const entry of [
    'prisma.config.ts',
    'src',
    'client.ts',
    'package.json',
  ]) {
    cpSync(join(here, entry), join(work, entry), { recursive: true })
  }
  symlinkSync(join(here, 'node_modules'), join(work, 'node_modules'), 'dir')
}

function addColumn() {
  const file = join(work, 'src', 'prisma', 'contract.prisma')
  const source = readFileSync(file, 'utf8')
  if (!source.includes(ANCHOR)) {
    throw new StepFailure(`contract has no line ${JSON.stringify(ANCHOR)}`)
  }
  writeFileSync(file, source.replace(ANCHOR, `${ANCHOR}${ADDED_COLUMN}`))
}

async function main() {
  log(`# ${label}`)
  prepareWorkCopy()
  const steps: [string, () => Promise<unknown>][] = [
    [
      'contract_emit',
      () => prisma('contract', 'emit'),
    ],
    [
      'db_init',
      () => prisma('db', 'init', '--yes'),
    ],
    [
      'db_verify',
      () => prisma('db', 'verify'),
    ],
    [
      'contract_change',
      async () => {
        addColumn()
        await prisma('contract', 'emit')
      },
    ],
    [
      'migration_plan',
      () => prisma('migration', 'plan', '--name', 'add-post-views', '--yes'),
    ],
    [
      'db_migrate',
      () => prisma('db', 'migrate', '--yes'),
    ],
    [
      'db_verify_after_migrate',
      () => prisma('db', 'verify'),
    ],
  ]
  let failed = false
  for (const [name, fn] of steps) {
    if (failed) {
      log(`${name} fail 0 skipped after a failed step`)
      continue
    }
    const start = performance.now()
    try {
      await fn()
      log(`${name} ok ${Math.round(performance.now() - start)}`)
    }
    catch (error) {
      failed = true
      log(`${name} fail ${Math.round(performance.now() - start)} ${describe(error)}`)
    }
  }
  if (failed) {
    log('client_* fail 0 skipped after a failed step')
  }
  else {
    try {
      process.stdout.write(await run(process.execPath, ['client.ts'], 'node'))
    }
    catch (error) {
      failed = true
      log(error instanceof Error
        ? error.message
        : String(error))
    }
  }
  log(`# ${label}: ${failed
    ? 'fail'
    : 'ok'}`)
  process.exitCode = failed
    ? 1
    : 0
}

main().catch((error: unknown) => {
  process.stderr.write(`${label}: ${describe(error)}\n`)
  process.exitCode = 1
})
