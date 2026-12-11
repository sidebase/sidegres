import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { WireClient } from '../test/helpers/wire.ts'

const runFile = promisify(execFile)
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SIDEGRES_')))

async function prepare(archive: string, consumer: string) {
  const files = await readFile(archive)
  const sha256 = createHash('sha256').update(files).digest('hex')
  const expected = (await readFile(`${archive}.sha256`, 'utf8')).trim().split(/\s+/, 1)[0]
  assert.equal(sha256, expected, 'Package checksum mismatch')
  await mkdir(consumer, { recursive: true })
  await writeFile(join(consumer, 'package.json'), JSON.stringify({
    name: 'sidegres-release-smoke',
    private: true,
    type: 'module',
    dependencies: { '@sidebase/sidegres': 'file:./sidegres.tgz' },
  }), { flag: 'wx' })
  await writeFile(join(consumer, 'pnpm-workspace.yaml'), 'packages: []\ntrustPolicy: no-downgrade\n', { flag: 'wx' })
  await writeFile(join(consumer, 'sidegres.tgz'), files, { flag: 'wx' })
  process.stdout.write(`Verified package SHA-256 ${sha256}\n`)
}

async function start(binary: string, args: string[], run: (port: number) => Promise<void>) {
  const child = spawn(process.execPath, [
    binary,
    'start',
    '--host',
    '127.0.0.1',
    '--port',
    '0',
    '--no-interactive',
    ...args,
  ], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const ready = Promise.withResolvers<number>()
  const exited = Promise.withResolvers<number | null>()
  const failed = Promise.withResolvers<never>()
  let output = ''
  let passed = false
  const timer = setTimeout(() => failed.reject(new Error(`Sidegres smoke timed out:\n${output}`)), 30_000)
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk
    const port = /^listening on port (\d+)\r?\n/m.exec(output)?.[1]
    if (port !== undefined) {
      ready.resolve(Number(port))
    }
  })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk
  })
  child.once('error', failed.reject)
  child.once('close', (code) => {
    const error = new Error(`Sidegres exited with ${code}:\n${output}`)
    ready.reject(error)
    if (code !== 0) {
      failed.reject(error)
    }
    exited.resolve(code)
  })
  try {
    await Promise.race([
      ready.promise.then(run),
      failed.promise,
    ])
    const deadline = setTimeout(() => child.kill('SIGKILL'), 10_000)
    try {
      assert.equal(await exited.promise, 0, output)
    }
    finally {
      clearTimeout(deadline)
    }
    passed = true
  }
  finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
    }
    await exited.promise
    if (!passed) {
      process.stderr.write(`Sidegres smoke server output:\n${output}`)
    }
  }
}

async function withConnection(port: number, run: (client: WireClient) => Promise<void>, database?: string) {
  const client = await WireClient.connect(port, database)
  try {
    await run(client)
  }
  finally {
    client.close()
  }
}

async function expectQuery(client: WireClient, sql: string, expected: string) {
  const result = await client.query(sql)
  assert.deepEqual(result.errors, [], sql)
  assert.deepEqual(result.rows, [
    [expected],
  ], sql)
}

async function smoke(consumer: string) {
  const installed = join(consumer, 'node_modules/@sidebase/sidegres')
  const binary = join(installed, 'dist/cli/main.mjs')
  const options = { cwd: consumer, env, timeout: 20_000 }
  const run = (args: string[]) => runFile(process.execPath, [binary, ...args], options)
  const runLauncher = (arg: '--version' | '--help') => process.platform === 'win32'
    ? runFile('cmd.exe', [
        '/d',
        '/c',
        'node_modules\\.bin\\sidegres.cmd',
        arg,
      ], options)
    : runFile(join(consumer, 'node_modules/.bin/sidegres'), [arg], options)
  const version = (await runLauncher('--version')).stdout.trim()
  assert.match(version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/)
  assert.equal(version, (await run(['--version'])).stdout.trim())
  assert.match((await runLauncher('--help')).stdout, /Start the server/)
  await Promise.all([
    'LICENSE',
    'README.md',
    'dist/transfer/sql/dumpWorker.mjs',
    'dist/upgrade/children/dumpWithWasm.mjs',
    'dist/transfer/sql/messageFramer.mjs',
    'dist/upgrade/children/serveOld.mjs',
    'dist/upgrade/children/tableInventory.mjs',
  ].map(path => stat(join(installed, path))))

  await runFile(process.execPath, ['--input-type=module', '-e', `
    import { createServer } from '@sidebase/sidegres'
    const server = await createServer({ dataDir: 'memory://', port: 0, hosts: ['127.0.0.1'] })
    await server.close()
  `], options)

  const work = await mkdtemp(join(consumer, 'smoke-'))
  const home = join(work, 'db')
  const health = join(work, 'db-healthy')
  const config = join(work, 'sidegres.config.mjs')
  await writeFile(config, 'export default { mainDatabaseAliases: [\'smoke_alias\'] }\n', { flag: 'wx' })
  async function checkSnapshotNames() {
    const locator = ['--dir', home]
    await run([
      'snapshot',
      'save',
      'ReleaseProof',
      ...locator,
    ])
    const alternative = await stat(join(home, 'snapshots/releaseproof.json')).then(() => true, (error: unknown) => {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw error
      }
      return false
    })
    if (alternative) {
      await assert.rejects(run([
        'snapshot',
        'save',
        'releaseproof',
        '--force',
        ...locator,
      ]), { stderr: /NAME_INVALID/ })
      await assert.rejects(run([
        'snapshot',
        'delete',
        'releaseproof',
        ...locator,
      ]), { stderr: /NAME_INVALID/ })
    }
    else {
      await run([
        'snapshot',
        'save',
        'releaseproof',
        ...locator,
      ])
      await run([
        'snapshot',
        'delete',
        'releaseproof',
        ...locator,
      ])
    }
    assert.ok((await stat(join(home, 'snapshots/ReleaseProof.tgz'))).isFile())
    if (process.platform !== 'win32') {
      for (const path of ['', 'data', 'snapshots']) {
        assert.equal((await stat(join(home, path))).mode & 0o777, 0o700, path)
      }
      for (const path of ['ReleaseProof.tgz', 'ReleaseProof.json']) {
        assert.equal((await stat(join(home, 'snapshots', path))).mode & 0o777, 0o600, path)
      }
    }
    assert.match((await run([
      'snapshot',
      'list',
      '--json',
      ...locator,
    ])).stdout, /"name": "ReleaseProof"/)
  }

  async function check(port: number, locator: string[], sync: string, runQueries: (client: WireClient) => Promise<void>) {
    const status: unknown = JSON.parse((await run(['status', '--json', ...locator])).stdout)
    assert.ok(status !== null && typeof status === 'object' && 'running' in status && status.running === true)
    await withConnection(port, async (client) => {
      await expectQuery(client, 'SHOW synchronous_commit', sync)
      await runQueries(client)
    })
    await run(['stop', ...locator])
  }
  try {
    const disk = [
      '--dir',
      home,
      '--health-file',
      health,
      '--config',
      config,
    ]
    await start(binary, disk, port => check(port, [
      '--dir',
      home,
      '--port',
      String(port),
    ], 'on', async (client) => {
      await expectQuery(client, 'CREATE TABLE proof (n int); INSERT INTO proof VALUES (42) RETURNING n', '42')
      await assert.rejects(run([
        'reset',
        '--dir',
        home,
        '--port',
        '0',
        '--yes',
      ]), {
        code: 2,
        stderr: /port.*0/i,
      })
      await withConnection(port, alias => expectQuery(alias, 'SELECT n FROM proof', '42'), 'smoke_alias')
      await checkSnapshotNames()
    }))
    await assert.rejects(stat(health), { code: 'ENOENT' })
    await assert.rejects(stat(join(home, 'server.json')), { code: 'ENOENT' })
    await start(binary, disk, port => check(port, ['--dir', home], 'on', async (client) => {
      await expectQuery(client, 'SELECT n FROM proof', '42')
      await rename(health, join(work, 'original-health'))
      await writeFile(health, '', { flag: 'wx' })
    }))
    assert.equal(await readFile(health, 'utf8'), '')
    await start(binary, [
      '--memory',
      '-x',
      'pg_trgm',
      '--auto-create-extension',
    ], port => check(port, [
      '--port',
      String(port),
    ], 'off', async (main) => {
      const similarity = 'SELECT public.similarity(\'sidegres\', \'sidegres\')'
      const hasExtension = 'SELECT EXISTS (SELECT FROM pg_extension WHERE extname = \'pg_trgm\')'
      await expectQuery(main, similarity, '1')
      await expectQuery(main, `
        DROP SCHEMA public CASCADE;
        CREATE SCHEMA public;
        CREATE TABLE proof (document text);
        CREATE INDEX proof_trgm ON proof USING gin (document gin_trgm_ops);
        ${similarity}
      `, '1')
      await withConnection(port, async (shadow) => {
        await expectQuery(shadow, hasExtension, 'f')
        await expectQuery(shadow, `CREATE EXTENSION pg_trgm; ${similarity}`, '1')
      }, 'prisma-shadow')
      await withConnection(port, shadow => expectQuery(shadow, hasExtension, 'f'), 'prisma-shadow')
    }))
  }
  finally {
    await rm(work, { recursive: true, force: true })
  }
  process.stdout.write(`Packed CLI and API passed on ${process.platform}, Node ${process.version}\n`)
}

async function types(consumer: string) {
  const ts = await import('typescript')
  const work = await mkdtemp(join(consumer, 'types-'))
  const example = join(work, 'index.mts')
  try {
    await writeFile(example, `
      import type { CreateServerOptions, SidegresServer, StatusResult, TransferService } from '@sidebase/sidegres'
      import { createServer, defineConfig } from '@sidebase/sidegres'

      const config = defineConfig({ extensions: ['pg_trgm'], autoCreateExtension: true, mainDatabaseAliases: ['app_dev'] })
      const options: CreateServerOptions = { ...config, dataDir: 'memory://', port: 0 }
      const server: SidegresServer = await createServer(options)
      const status: StatusResult = await server.status()
      const transfer: TransferService = server.transfer
      await transfer.snapshotSave('proof', { force: true })
      await transfer.reset({ to: 'proof' })
      await server.close()
      void status
    `)
    const program = ts.createProgram([example], {
      strict: true,
      exactOptionalPropertyTypes: true,
      noEmit: true,
      target: ts.ScriptTarget.ES2024,
      module: ts.ModuleKind.NodeNext,
      types: ['node'],
    })
    const diagnostics = ts.getPreEmitDiagnostics(program)
    assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, {
      getCurrentDirectory: () => ts.sys.getCurrentDirectory(),
      getCanonicalFileName: filename => filename,
      getNewLine: () => ts.sys.newLine,
    }))
  }
  finally {
    await rm(work, { recursive: true, force: true })
  }
  process.stdout.write('Packed API declarations passed strict TypeScript\n')
}

const [command, path, installDir] = process.argv.slice(2)
if (command === 'prepare' && path && installDir) {
  await prepare(resolve(path), resolve(installDir))
}
else if (command === 'smoke' && path && installDir === undefined) {
  await smoke(resolve(path))
}
else if (command === 'types' && path && installDir === undefined) {
  await types(resolve(path))
}
else {
  throw new Error('Usage: release-package.ts prepare <tarball> <consumer-dir> | smoke <consumer-dir> | types <consumer-dir>')
}
