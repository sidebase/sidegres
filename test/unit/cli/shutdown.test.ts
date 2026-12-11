import { describe, expect, it, vi } from 'vitest'
import { installShutdown, quitRequest } from '../../../src/cli/shutdown.ts'
import { silentLogger } from '../../../src/logger.ts'

function setup() {
  const listeners = new Map<string, (signal: NodeJS.Signals) => void>()
  const exits: number[] = []
  const shutdown = installShutdown({
    logger: silentLogger,
    on: (signal, listener) => listeners.set(signal, listener),
    exit: code => exits.push(code),
  })
  function emit(signal: NodeJS.Signals) {
    listeners.get(signal)?.(signal)
  }
  return { shutdown, emit, exits, listeners }
}

describe('shutdown', () => {
  it('listens to SIGINT, SIGTERM and SIGHUP', () => {
    expect([
      ...setup().listeners.keys(),
    ]).toEqual(['SIGINT', 'SIGTERM', 'SIGHUP'])
  })

  it('closes the attached server and exits 0', async () => {
    const { shutdown, emit, exits } = setup()
    const close = vi.fn(async () => {})
    shutdown.attach({ close })
    emit('SIGTERM')
    await vi.waitFor(() => expect(exits).toEqual([0]))
    expect(close).toHaveBeenCalledOnce()
  })

  it('closes a server that becomes ready after a signal during startup', async () => {
    const { shutdown, emit, exits } = setup()
    expect(shutdown.signal.aborted).toBe(false)
    emit('SIGINT')
    expect(shutdown.requested).toBe(true)
    expect(shutdown.signal.aborted).toBe(true)
    expect(exits).toEqual([])
    const close = vi.fn(async () => {})
    shutdown.attach({ close })
    await vi.waitFor(() => expect(exits).toEqual([0]))
    expect(close).toHaveBeenCalledOnce()
  })

  it('reports 128 + the signal number for a signal that aborts startup, the requested code otherwise', () => {
    const interrupted = setup()
    interrupted.emit('SIGINT')
    expect(interrupted.shutdown.startupAbortExitCode).toBe(130)
    const terminated = setup()
    terminated.emit('SIGTERM')
    expect(terminated.shutdown.startupAbortExitCode).toBe(143)
    const splash = setup()
    splash.shutdown.request('SIGINT received', { signal: 'SIGINT' })
    expect(splash.shutdown.startupAbortExitCode).toBe(130)
    const quit = setup()
    quit.shutdown.request('quit requested', { silent: true })
    expect(quit.shutdown.startupAbortExitCode).toBe(0)
  })

  it('exits 130 after Ctrl+C at a startup prompt and 0 after q', () => {
    const interrupted = setup()
    interrupted.shutdown.request('quit requested', quitRequest('interrupt'))
    expect(interrupted.shutdown.startupAbortExitCode).toBe(130)
    const quit = setup()
    quit.shutdown.request('quit requested', quitRequest('quit'))
    expect(quit.shutdown.startupAbortExitCode).toBe(0)
  })

  it('logs the reason unless the caller already told the user', () => {
    const info = vi.fn()
    const logger = { ...silentLogger, info }
    const quiet = installShutdown({
      logger,
      on: () => {},
      exit: () => {},
    })
    quiet.request('quit requested', { silent: true })
    expect(info).not.toHaveBeenCalled()
    const loud = installShutdown({
      logger,
      on: () => {},
      exit: () => {},
    })
    loud.request('stop requested')
    expect(info).toHaveBeenCalledWith('stop requested, shutting down')
  })

  it('exits with the requested code after the close', async () => {
    const { shutdown, exits } = setup()
    const close = vi.fn(async () => {})
    shutdown.attach({ close })
    shutdown.request('PGlite stopped', { silent: true, exitCode: 1 })
    await vi.waitFor(() => expect(exits).toEqual([1]))
    expect(close).toHaveBeenCalledOnce()
  })

  it('forces exit 1 on a second signal', () => {
    const { shutdown, emit, exits } = setup()
    shutdown.attach({
      close: () => new Promise(() => {}),
    })
    emit('SIGINT')
    emit('SIGINT')
    expect(exits).toEqual([1])
  })

  it('exits 1 when closing fails', async () => {
    const { shutdown, emit, exits } = setup()
    shutdown.attach({
      close: async () => {
        throw new Error('stuck')
      },
    })
    emit('SIGHUP')
    await vi.waitFor(() => expect(exits).toEqual([1]))
  })
})

describe('shutdown: ignoreInterrupts', () => {
  it('ignores SIGINT (not SIGTERM) until released', async () => {
    const { shutdown, emit, exits } = setup()
    const close = vi.fn(async () => {})
    shutdown.attach({ close })
    const release = shutdown.ignoreInterrupts()
    emit('SIGINT')
    expect(shutdown.requested).toBe(false)
    release()
    release()
    emit('SIGINT')
    expect(shutdown.requested).toBe(true)
    await vi.waitFor(() => expect(exits).toEqual([0]))
  })

  it('still honours SIGTERM while interrupts are ignored', () => {
    const { shutdown, emit } = setup()
    shutdown.ignoreInterrupts()
    emit('SIGTERM')
    expect(shutdown.requested).toBe(true)
  })
})
