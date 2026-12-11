import type { SpawnOptions } from 'node:child_process'
import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'pathe'

interface Exit { code: number | null, signal: NodeJS.Signals | null, error?: Error }

export function createScope(logDir: string) {
  const controller = new AbortController()
  const active = new Set<ReturnType<typeof launch>>()
  const secrets = new Set<string>()

  function hide(value: string) {
    if (value) {
      secrets.add(value)
    }
  }

  function redact(text: string) {
    let result = text.replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, '[database URL]')
    for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
      result = result.replaceAll(secret, '[redacted]')
    }
    return result
  }

  function launch(name: string, executable: string, args: string[], options: SpawnOptions = {}, cleanup = false) {
    if (!cleanup) {
      controller.signal.throwIfAborted()
    }
    const child = spawn(executable, args, {
      ...options,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let exit: Exit | undefined
    let expected = false
    let output = ''
    const log = join(logDir, `${name}.log`)
    const outputWaiters = new Set<() => void>()
    function notifyOutputWaiters() {
      for (const probe of outputWaiters) {
        probe()
      }
    }
    function record(data: string) {
      const safe = redact(data)
      appendFileSync(log, safe, { mode: 0o600 })
      output = (output + safe).slice(-256_000)
    }
    function listen(stream: NodeJS.ReadableStream | null) {
      let pending = ''
      stream?.setEncoding('utf8')
      stream?.on('data', (data: string) => {
        pending += data
        const newline = pending.lastIndexOf('\n')
        if (newline >= 0) {
          record(pending.slice(0, newline + 1))
          pending = pending.slice(newline + 1)
          notifyOutputWaiters()
        }
      })
      return () => record(pending)
    }
    const finishStdout = listen(child.stdout)
    const finishStderr = listen(child.stderr)
    const { promise: closed, resolve } = Promise.withResolvers<Exit>()

    function signal(value: NodeJS.Signals) {
      if (child.pid === undefined || exit !== undefined) {
        return
      }
      try {
        process.kill(process.platform === 'win32'
          ? child.pid
          : -child.pid, value)
      }
      catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
          throw error
        }
      }
    }

    async function stop(value: NodeJS.Signals = 'SIGTERM') {
      expected = true
      notifyOutputWaiters()
      signal(value)
      const escalation = setTimeout(signal, 5_000, 'SIGKILL')
      try {
        return await closed
      }
      finally {
        clearTimeout(escalation)
      }
    }

    function check() {
      if (exit !== undefined && !expected) {
        throw new Error(`${name} exited unexpectedly (${exit.error?.message ?? exit.signal ?? exit.code}). See ${log}`)
      }
    }

    function waitForOutput<T>(label: string, timeoutMs: number, select: (text: string) => T | undefined): Promise<T> {
      return new Promise((resolve, reject) => {
        const signal = controller.signal
        const timer = setTimeout(() => fail(new Error(`Timed out waiting for ${label}. See ${log}`)), timeoutMs)

        function cleanup() {
          clearTimeout(timer)
          outputWaiters.delete(probe)
          signal.removeEventListener('abort', abort)
        }
        function fail(error: unknown) {
          cleanup()
          reject(error)
        }
        function abort() {
          fail(signal.reason)
        }
        function probe() {
          try {
            signal.throwIfAborted()
            check()
            if (expected) {
              throw new Error(`${name} stopped while waiting for ${label}. See ${log}`)
            }
            const value = select(output)
            if (value !== undefined) {
              cleanup()
              resolve(value)
            }
          }
          catch (error) {
            fail(error)
          }
        }

        outputWaiters.add(probe)
        signal.addEventListener('abort', abort, { once: true })
        probe()
      })
    }

    const handle = {
      closed,
      stop,
      pid: child.pid,
      logFile: log,
      output: () => output,
      check,
      waitForOutput,
    }
    let spawnError: Error | undefined
    child.on('error', error => spawnError = error)
    child.once('close', (code, signal) => {
      finishStdout()
      finishStderr()
      exit = { code, signal, error: spawnError }
      notifyOutputWaiters()
      active.delete(handle)
      resolve(exit)
    })
    active.add(handle)
    return handle
  }

  async function command(name: string, executable: string, args: string[], options: SpawnOptions = {}, timeout = 120_000, cleanup = false) {
    const child = launch(name, executable, args, options, cleanup)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      void child.stop('SIGKILL')
    }, timeout)
    try {
      const { code, signal, error } = await child.closed
      if (timedOut || code !== 0) {
        throw new Error(`${name} ${timedOut
          ? 'timed out'
          : `failed (${error?.message ?? signal ?? code})`}\n${child.output().trim().split('\n').slice(-12).join('\n')}`)
      }
      return child.output()
    }
    finally {
      clearTimeout(timer)
    }
  }

  const interrupts = ['SIGINT', 'SIGTERM'] as const
  function interrupt(signal: NodeJS.Signals) {
    controller.abort(new Error(`Interrupted by ${signal}`))
    for (const child of active) {
      void child.stop()
    }
  }
  for (const name of interrupts) {
    process.on(name, interrupt)
  }

  return {
    logDir,
    launch,
    command,
    hide,
    redact,
    signal: controller.signal,
    async close() {
      for (const name of interrupts) {
        process.off(name, interrupt)
      }
      await Promise.all([...active].map(child => child.stop()))
    },
  }
}

export type Scope = ReturnType<typeof createScope>
export type Running = ReturnType<Scope['launch']>

export async function until<T>(scope: Scope, label: string, timeout: number, probe: () => Promise<T | undefined>, check?: () => void): Promise<T> {
  const end = performance.now() + timeout
  while (performance.now() < end) {
    scope.signal.throwIfAborted()
    check?.()
    const value = await probe()
    if (value !== undefined) {
      check?.()
      return value
    }
    await delay(50, undefined, { signal: scope.signal })
  }
  throw new Error(`Timed out waiting for ${label}`)
}

export async function rssMb(pid: number | undefined) {
  if (pid === undefined || process.platform !== 'linux') {
    return null
  }
  const status = await readFile(`/proc/${pid}/status`, 'utf8').catch(() => '')
  const kb = /^VmRSS:\s+(\d+)/m.exec(status)?.[1]
  return kb === undefined
    ? null
    : Number(kb) / 1024
}
