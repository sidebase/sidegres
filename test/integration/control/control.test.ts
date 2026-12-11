import type { Buffer } from 'node:buffer'
import type { OnlineServer } from '../../../src/cli/runner.ts'
import type { ControlHandlers, ControlServer, Method } from '../../../src/control/index.ts'
import type { SeedOperations, SeedResult } from '../../../src/seed/index.ts'
import { spawn } from 'node:child_process'
import { chmod, cp, lstat, stat, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import process from 'node:process'
import { join } from 'pathe'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { callOrRestartHint } from '../../../src/cli/transfer.ts'
import { callControl, CONTROL_VERSION, createControlServer, MAX_REQUEST_BYTES, SEED_METHODS, statusResultSchema } from '../../../src/control/index.ts'
import { createServer } from '../../../src/createServer.ts'
import { SidegresError } from '../../../src/errors.ts'
import { controlSocketPath } from '../../../src/home/index.ts'
import { localDir } from '../../../src/seed/index.ts'
import { seedHandlers, seedNotConfiguredHandlers } from '../../../src/seedHandlers.ts'
import { FakeClock } from '../../helpers/FakeClock.ts'
import { tempDirs } from '../home/helpers.ts'

vi.mock(import('node:fs/promises'), async (original) => {
  const fs = await original()
  return {
    ...fs,
    chmod: vi.fn(fs.chmod),
  }
})

const dirs = tempDirs('control')
const servers: ControlServer[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()))
})
afterAll(dirs.cleanup)

async function socketPath() {
  return join(await dirs.create('c'), 's.sock')
}

async function start(handlers: ControlHandlers, path?: string) {
  const server = await createControlServer({ path: path ?? await socketPath(), handlers })
  servers.push(server)
  return server
}

it.skipIf(process.platform === 'win32')('closes the listening socket if setting permissions fails', async () => {
  const path = await socketPath()
  vi.mocked(chmod).mockRejectedValueOnce(new Error('chmod failed'))
  await expect(createControlServer({ path, handlers: {} })).rejects.toThrow('chmod failed')
  await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  await start({}, path)
})

async function rejection(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (caught: unknown) => caught)
  if (!(error instanceof SidegresError)) {
    throw new Error(`expected SidegresError, got ${String(error)}`)
  }
  return error
}

/** Sends a raw line and returns all response lines, parsed. */
function rawRequest(path: string, line: string) {
  return new Promise<unknown[]>((resolve, reject) => {
    const socket = connect(path)
    let data = ''
    socket.on('connect', () => socket.write(line))
    socket.on('data', (chunk: Buffer) => {
      data += chunk.toString()
    })
    socket.on('end', () => resolve(data.trim().split('\n').map((entry): unknown => JSON.parse(entry))))
    socket.on('error', reject)
  })
}

const isWindows = process.platform === 'win32'

describe('control channel', () => {
  it('round-trips a request and its result', async () => {
    const server = await start({
      status: async params => ({ echo: params, ok: true }),
    })
    expect(await callControl(server.path, 'status', { a: 1 })).toEqual({
      echo: { a: 1 },
      ok: true,
    })
  })

  it('streams progress and log events before the result', async () => {
    const server = await start({
      export: async (_params, context) => {
        context.progress('dumping')
        context.log('info', 'started')
        context.progress('writing', 1, 2)
        context.log('warn', 'slow')
        return 'done'
      },
    })
    const events: unknown[] = []
    const result = await callControl(server.path, 'export', null, {
      onProgress: event => events.push(['progress', event]),
      onLog: event => events.push(['log', event]),
    })
    expect(result).toBe('done')
    expect(events).toEqual([
      [
        'progress',
        { phase: 'dumping' },
      ],
      [
        'log',
        { level: 'info', message: 'started' },
      ],
      [
        'progress',
        { phase: 'writing', done: 1, total: 2 },
      ],
      [
        'log',
        { level: 'warn', message: 'slow' },
      ],
    ])
  })

  it('rethrows a SidegresError of a handler with code and details', async () => {
    const server = await start({
      'snapshot.restore': async () => {
        throw new SidegresError('SNAPSHOT_NOT_FOUND', 'no snapshot x', {
          details: { name: 'x' },
        })
      },
    })
    const error = await rejection(callControl(server.path, 'snapshot.restore', { name: 'x' }))
    expect(error).toMatchObject({
      code: 'SNAPSHOT_NOT_FOUND',
      message: 'no snapshot x',
      details: { name: 'x' },
    })
  })

  it('reports other handler errors as INTERNAL_ERROR', async () => {
    const server = await start({
      status: async () => {
        throw new Error('boom')
      },
    })
    expect(await rejection(callControl(server.path, 'status'))).toMatchObject({ code: 'INTERNAL_ERROR', message: 'boom' })
  })

  it('answers another protocol version with CONTROL_VERSION', async () => {
    const server = await start({
      status: async () => 1,
    })
    const [event] = await rawRequest(server.path, `${JSON.stringify({ v: CONTROL_VERSION + 1, method: 'status', params: null })}\n`)
    expect(event).toMatchObject({ event: 'error', code: 'CONTROL_VERSION' })
    expect(JSON.stringify(event)).toContain('same sidegres version')
  })

  it('refuses a v2 client from before seed snapshots with CONTROL_VERSION', async () => {
    expect(CONTROL_VERSION).toBe(3)
    const server = await start({
      status: async () => 1,
    })
    const [event] = await rawRequest(server.path, `${JSON.stringify({ v: 2, method: 'snapshot.list', params: null })}\n`)
    expect(event).toMatchObject({ event: 'error', code: 'CONTROL_VERSION' })
    expect(JSON.stringify(event)).toContain('same sidegres version')
  })

  it.each([
    ['not json', 'nope\n'],
    ['not an object', '[1]\n'],
    ['an unknown method', `${JSON.stringify({ v: CONTROL_VERSION, method: 'drop', params: null })}\n`],
    ['a method without handler', `${JSON.stringify({ v: CONTROL_VERSION, method: 'reset', params: null })}\n`],
  ])('answers %s with CONTROL_INVALID', async (_name, line) => {
    const server = await start({
      status: async () => 1,
    })
    const events = await rawRequest(server.path, line)
    expect(events).toEqual([
      expect.objectContaining({ event: 'error', code: 'CONTROL_INVALID' }),
    ])
  })

  it('throws NOT_RUNNING without a server', async () => {
    expect(await rejection(callControl(await socketPath(), 'status'))).toMatchObject({ code: 'NOT_RUNNING' })
  })

  it.skipIf(isWindows)('creates the socket with mode 0600 and removes it at close', async () => {
    const server = await start({
      status: async () => 1,
    })
    expect((await stat(server.path)).mode & 0o777).toBe(0o600)
    await server.close()
    await expect(lstat(server.path)).rejects.toThrow()
    expect(await rejection(callControl(server.path, 'status'))).toMatchObject({ code: 'NOT_RUNNING' })
  })

  it.skipIf(isWindows)('removes a stale socket file before listening', async () => {
    const path = await socketPath()
    // A process killed while listening leaves its socket file behind.
    const child = spawn(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, 'SIGKILL'))`])
    await new Promise(resolve => child.once('exit', resolve))
    expect((await lstat(path)).isSocket()).toBe(true)
    const server = await start({
      status: async () => 'fresh',
    }, path)
    expect(await callControl(server.path, 'status')).toBe('fresh')
  })

  it.skipIf(isWindows)('refuses a path that is not a socket', async () => {
    const path = await socketPath()
    await writeFile(path, 'x')
    expect(await rejection(createControlServer({ path, handlers: {} }))).toMatchObject({ code: 'CONTROL_INVALID' })
  })

  it('lets a running request finish before close completes', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered = false
    const server = await createControlServer({
      path: await socketPath(),
      handlers: {
        status: async () => {
          entered = true
          await gate
          return 'finished'
        },
      },
    })
    const call = callControl(server.path, 'status')
    await vi.waitFor(() => expect(entered).toBe(true))
    let closed = false
    const closing = server.close().then(() => {
      closed = true
    })
    await new Promise(resolve => setImmediate(resolve))
    expect(closed).toBe(false)
    release()
    expect(await call).toBe('finished')
    await closing
    expect(closed).toBe(true)
  })
  it('answers a request without newline over 1 MB with CONTROL_INVALID', async () => {
    const server = await start({
      status: async () => 1,
    })
    const events = await rawRequest(server.path, 'x'.repeat(MAX_REQUEST_BYTES + 10))
    expect(events).toEqual([
      expect.objectContaining({ event: 'error', code: 'CONTROL_INVALID', message: 'request too large' }),
    ])
  })

  it('rejects a terminated request above the limit before invoking its handler', async () => {
    const status = vi.fn(async () => 'ok')
    const server = await start({ status })
    const prefix = `{"v":${CONTROL_VERSION},"method":"status","params":"`
    const body = 'x'.repeat(MAX_REQUEST_BYTES - prefix.length - 2)

    expect(await rawRequest(server.path, `${prefix}${body}"}\n`)).toEqual([
      { event: 'result', data: 'ok' },
    ])
    expect(await rawRequest(server.path, `${prefix}${body}x"}\n`)).toEqual([
      { event: 'error', code: 'CONTROL_INVALID', message: 'request too large' },
    ])
    expect(status).toHaveBeenCalledOnce()
  })

  it('gives up with CONTROL_TIMEOUT when no result arrives', async () => {
    let release = () => {}
    const server = await start({
      status: () => new Promise<void>((resolve) => {
        release = resolve
      }),
    })
    expect(await rejection(callControl(server.path, 'status', null, { timeoutMs: 50 }))).toMatchObject({ code: 'CONTROL_TIMEOUT' })
    // close() waits for running requests.
    release()
  })

  it.skipIf(isWindows)('creates a missing socket directory with mode 0700', async () => {
    const path = join(await dirs.create('mk'), 'private', 's.sock')
    const server = await start({
      status: async () => 1,
    }, path)
    expect((await stat(join(path, '..'))).mode & 0o777).toBe(0o700)
    expect(await callControl(server.path, 'status')).toBe(1)
  })

  it.skipIf(isWindows)('refuses to listen in a directory others can access', async () => {
    const dir = await dirs.create('open')
    await chmod(dir, 0o755)
    expect(await rejection(createControlServer({
      path: join(dir, 's.sock'),
      handlers: {},
    }))).toMatchObject({ code: 'REGISTRY_UNSAFE' })
    await expect(lstat(join(dir, 's.sock'))).rejects.toThrow()
  })
  it.skipIf(isWindows)('refuses a socket path over the platform limit with SOCKET_PATH_TOO_LONG', async () => {
    const path = join(await dirs.create('long'), `${'x'.repeat(120)}.sock`)
    const error = await rejection(createControlServer({ path, handlers: {} }))
    expect(error).toMatchObject({ code: 'SOCKET_PATH_TOO_LONG' })
    expect(error.message).toContain('TMPDIR')
  })

  it('tells a handler when its client disconnects before the result', async () => {
    const seen: { disconnected?: AbortSignal, signal?: AbortSignal } = {}
    const server = await start({
      status: (_params, context) => {
        seen.disconnected = context.disconnected
        seen.signal = context.signal
        return new Promise((resolve) => {
          context.disconnected.addEventListener('abort', () => resolve(null))
        })
      },
    })
    const socket = connect(server.path)
    socket.on('error', () => {})
    socket.on('connect', () => socket.write(`${JSON.stringify({ v: CONTROL_VERSION, method: 'status', params: null })}\n`))
    await vi.waitFor(() => expect(seen.disconnected).toBeDefined())
    expect(seen.disconnected?.aborted).toBe(false)
    socket.destroy()
    await vi.waitFor(() => expect(seen.disconnected?.aborted).toBe(true))
    expect(seen.signal?.aborted).toBe(false)
  })

  it('aborts handlers and cuts them off after the close grace period', async () => {
    const clock = new FakeClock()
    const seen: { signal?: AbortSignal } = {}
    const server = await createControlServer({
      path: await socketPath(),
      closeGraceMs: 1000,
      timers: clock,
      handlers: {
        status: (_params, context) => {
          seen.signal = context.signal
          return new Promise(() => {})
        },
      },
    })
    const call = rejection(callControl(server.path, 'status'))
    await vi.waitFor(() => expect(seen.signal).toBeDefined())
    let closed = false
    const closing = server.close().then(() => {
      closed = true
    })
    expect(seen.signal?.aborted).toBe(true)
    await new Promise(resolve => setImmediate(resolve))
    expect(closed).toBe(false)
    clock.advance(999)
    await new Promise(resolve => setImmediate(resolve))
    expect(closed).toBe(false)
    clock.advance(1)
    await closing
    expect(await call).toMatchObject({ code: 'NOT_RUNNING' })
  })
})

function online(path: string): OnlineServer {
  return {
    info: {
      pid: 99,
      mode: 'server',
      port: 1,
      hosts: [],
      controlSocket: path,
      startedAt: new Date(0).toISOString(),
      toolVersion: '0',
      pgMajor: '18',
      instanceId: 'b63ebc2e-4aed-4b56-8310-ea410ce219f0',
      homeDir: '/home',
      dataDir: '/home/data',
    },
    call: (method, params, options) => callControl(path, method, params, options),
    isClosed: async () => false,
  }
}

describe('seed methods', () => {
  it.each(SEED_METHODS)('%s answers SEED_NOT_CONFIGURED without a seed', async (method) => {
    const server = await start(seedNotConfiguredHandlers())
    const error = await rejection(callControl(server.path, method, {}))
    expect(error.code).toBe('SEED_NOT_CONFIGURED')
  })
})

describe('foreign errors', () => {
  it('sends the code of a SidegresError from another package copy', async () => {
    const server = await start({
      'seed.status': async () => {
        throw Object.assign(new Error('acme/app-testdata is not reachable'), {
          name: 'SidegresError',
          code: 'SEED_SOURCE_UNAVAILABLE',
          details: { repo: 'acme/app-testdata' },
        })
      },
    })
    const error = await rejection(callControl(server.path, 'seed.status', {}))
    expect(error).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      details: { repo: 'acme/app-testdata' },
    })
  })
})

describe('seed handlers', () => {
  function fakeSeed() {
    const calls: Array<[string, unknown]> = []
    const result: SeedResult = {
      operation: 'seed',
      label: 'local:./testdata',
      version: 'v1',
      tableCount: 1,
      rowCount: 1,
      after: null,
      afterDurationMs: null,
      afterLines: 0,
      afterChangedSchema: false,
      verify: null,
      params: {},
      seedSnapshot: false,
      preSeedSnapshot: false,
      fromCache: false,
      durationMs: 1,
    }
    const seed: SeedOperations = {
      run: async (options = {}) => {
        options.onProgress?.({ phase: 'apply', done: 1, total: 2 })
        calls.push([
          'run',
          {
            version: options.version,
            expectVersion: options.expectVersion,
            params: options.params,
            confirm: options.confirm,
            verify: options.verify,
          },
        ])
        return result
      },
      refresh: async (options = {}) => {
        calls.push(['refresh', options.params])
        return { ...result, operation: 'seed.refresh' }
      },
      reset: async () => ({ ...result, operation: 'seed.reset' }),
      undo: async () => ({ ...result, operation: 'seed.undo' }),
      verify: async () => ({ total: 0, failed: [] }),
      status: async () => {
        throw new SidegresError('SEED_NOT_SEEDED', 'not seeded')
      },
      prune: async (options = {}) => {
        calls.push(['prune', options.all])
        return { removedBytes: 0, removedEntries: 0 }
      },
    }
    return { seed, calls }
  }

  it('maps params and forwards progress', async () => {
    const { seed, calls } = fakeSeed()
    const server = await start(seedHandlers(seed))
    const events: string[] = []
    await callControl(server.path, 'seed.run', {
      confirmed: true,
      version: 'v2',
      expectVersion: 'v1',
      params: { 'demo.target_date': '' },
      verify: false,
    }, {
      onProgress: event => events.push(`${event.phase} ${event.done}/${event.total}`),
    })
    await callControl(server.path, 'seed.refresh', {
      params: { 'demo.target_date': '2026-06-10' },
    })
    await callControl(server.path, 'seed.prune', { all: true })
    expect(calls).toEqual([
      [
        'run',
        {
          version: 'v2',
          expectVersion: 'v1',
          params: { 'demo.target_date': '' },
          confirm: true,
          verify: false,
        },
      ],
      [
        'refresh',
        { 'demo.target_date': '2026-06-10' },
      ],
      ['prune', true],
    ])
    expect(events).toEqual(['apply 1/2'])
    expect(await callControl(server.path, 'seed.undo', {})).toMatchObject({ operation: 'seed.undo' })
    expect((await rejection(callControl(server.path, 'seed.status', {}))).code).toBe('SEED_NOT_SEEDED')
  })

  it('logs operations requested by other shells in the server terminal', async () => {
    const { seed } = fakeSeed()
    const lines: string[] = []
    const logger = {
      info: (message: string) => lines.push(`info: ${message}`),
      warn: (message: string) => lines.push(`warn: ${message}`),
    }
    const failing: SeedOperations = {
      ...seed,
      run: async (options = {}) => {
        if (options.confirm !== true) {
          throw new SidegresError('SEED_DATA_PRESENT', 'data present', {
            details: {
              tableCount: 1,
              rowCount: 1,
              label: 'local:./testdata',
              version: 'v1',
            },
          })
        }
        return seed.run(options)
      },
      refresh: async () => {
        throw new SidegresError('SEED_FAILED', 'refresh failed')
      },
    }
    const server = await start(seedHandlers(failing, { logger }))
    await rejection(callControl(server.path, 'seed.run', { confirmed: false }))
    await callControl(server.path, 'seed.run', { confirmed: true })
    await rejection(callControl(server.path, 'seed.refresh', {}))
    expect(lines).toEqual([
      'info: seed started (cli)',
      'info: seed waiting for confirmation (cli)',
      'info: seed started (cli)',
      'info: seeded local:./testdata v1 in 0s (cli)',
      'info: seed refresh started (cli)',
      'warn: seed refresh failed (cli): SEED_FAILED',
    ])
  })

  it.each([
    ['seed.run', {}],
    [
      'seed.run',
      {
        confirmed: true,
        params: { a: 1 },
      },
    ],
    [
      'seed.refresh',
      { extra: true },
    ],
    [
      'seed.reset',
      { force: true },
    ],
    [
      'seed.prune',
      { all: 'yes' },
    ],
  ] satisfies Array<[Method, unknown]>)('%s rejects invalid params %j', async (method, params) => {
    const server = await start(seedHandlers(fakeSeed().seed))
    expect((await rejection(callControl(server.path, method, params))).code).toBe('CONTROL_INVALID')
  })
})

describe('callOrRestartHint', () => {
  it('maps a method without handler to CONTROL_VERSION with a restart hint', async () => {
    const server = await start({
      status: async () => 1,
    })
    const error = await rejection(callOrRestartHint(online(server.path), 'seed.status', {}))
    expect(error).toMatchObject({
      code: 'CONTROL_VERSION',
      message: expect.stringContaining('Restart the running server with this Sidegres version'),
      details: { method: 'seed.status' },
    })
  })

  it('maps an older server\'s unknown method answer and keeps other errors', async () => {
    const server = await start({
      'seed.run': async () => {
        throw new SidegresError('CONTROL_INVALID', 'unknown method "seed.run"')
      },
      'seed.status': async () => {
        throw new SidegresError('CONTROL_INVALID', 'Invalid parameters for seed.status: params: invalid')
      },
      'seed.verify': async () => ({ total: 1, failed: 0 }),
    })
    const path = online(server.path)
    await expect(callOrRestartHint(path, 'seed.run', {}, { purpose: 'seed' })).rejects.toMatchObject({
      code: 'CONTROL_VERSION',
      message: 'Restart the running server with this Sidegres version to seed.',
    })
    await expect(callOrRestartHint(path, 'seed.status', {})).rejects.toMatchObject({ code: 'CONTROL_INVALID' })
    await expect(callOrRestartHint(path, 'seed.verify', {})).resolves.toEqual({ total: 1, failed: 0 })
  })
})

describe('status: seed block', () => {
  const FIXTURE = join(import.meta.dirname, '../../fixtures/seed/basic')

  it('reports the seed through the control socket; older and newer clients stay compatible', { timeout: 90_000 }, async () => {
    const configDir = await dirs.create('seed-status')
    await cp(FIXTURE, join(configDir, 'testdata'), { recursive: true })
    const server = await createServer({
      dataDir: 'memory://',
      port: 0,
      hosts: ['127.0.0.1'],
      configDir,
      seed: localDir('./testdata'),
    })
    try {
      const payload = await callControl(controlSocketPath(server.homeDir), 'status')
      const parsed = statusResultSchema.parse(payload)
      expect(parsed.seed).toEqual({
        label: 'local:./testdata',
        version: 'v2026.01.05-test',
        seededAt: expect.any(String),
        refreshedAt: null,
        stale: false,
        newerVersion: null,
        running: null,
        startupError: null,
        canRefresh: true,
        canReset: true,
        canUndo: false,
        canVerify: true,
        refreshParams: ['demo.target_date'],
        detached: false,
        sourceChanged: false,
        params: { 'demo.target_date': null },
        hasRefreshStep: true,
        memory: true,
        hasStaleCheck: true,
        hasAfter: false,
        refreshParamFields: [
          {
            key: 'demo.target_date',
            type: 'date',
            description: 'Monday of the week the data is shifted to; default current week',
          },
        ],
      })
      // A server without the TUI fields still parses.
      const { hasRefreshStep: _step, memory: _memory, hasStaleCheck: _check, hasAfter: _after, refreshParamFields: _fields, ...oldSeed } = parsed.seed ?? {}
      expect(statusResultSchema.parse({ ...parsed, seed: oldSeed }).seed).toEqual(oldSeed)
      const older = statusResultSchema.omit({ seed: true }).parse(payload)
      expect('seed' in older).toBe(false)
      const { seed: _seed, ...fromOlderServer } = parsed
      expect(statusResultSchema.parse(fromOlderServer).seed).toBeUndefined()
    }
    finally {
      await server.close()
    }
  })

  it('answers from files and memory only: no staleness query per call', { timeout: 90_000 }, async () => {
    const configDir = await dirs.create('seed-status-cheap')
    await cp(FIXTURE, join(configDir, 'testdata'), { recursive: true })
    const base = localDir('./testdata')
    const isStale = vi.fn(base.isStale?.bind(base))
    const server = await createServer({
      dataDir: 'memory://',
      port: 0,
      hosts: ['127.0.0.1'],
      configDir,
      seed: Object.freeze({ ...base, isStale }),
    })
    try {
      const after = isStale.mock.calls.length
      for (let poll = 0; poll < 3; poll++)
        expect((await server.status()).seed?.stale).toBe(false)
      expect(isStale.mock.calls.length).toBe(after)
    }
    finally {
      await server.close()
    }
  })
})
