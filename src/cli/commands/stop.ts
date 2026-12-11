import type { OnlineServer } from '../runner.ts'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { msString } from '../../config/index.ts'
import { SidegresError } from '../../errors.ts'
import { DEFAULT_STOP_TIMEOUT_MS } from '../args.ts'
import { withServerOrOffline } from '../runner.ts'
import { resolveTarget } from '../target.ts'

const POLL_MS = 50

export interface StopDeps {
  now?: () => number
  wait?: (ms: number) => Promise<unknown>
}

function stopTimeout(server: OnlineServer, timeoutMs: number, cause?: unknown) {
  const { pid, homeDir } = server.info
  return new SidegresError('STOP_TIMEOUT', `Server (pid ${pid}) did not finish cleaning up ${homeDir} within ${timeoutMs} ms`, {
    details: { pid, homeDir, timeoutMs },
    ...(cause === undefined
      ? {}
      : { cause }),
  })
}

/** Sends `shutdown` and waits for the selected instance to finish cleanup. */
export async function stopServer(server: OnlineServer, timeoutMs: number, deps: StopDeps = {}) {
  const now = deps.now ?? (() => Date.now())
  const wait = deps.wait ?? delay
  const deadline = now() + timeoutMs
  const { pid } = server.info
  try {
    await server.call('shutdown', null, { timeoutMs })
  }
  catch (error) {
    if (error instanceof SidegresError && error.code === 'CONTROL_TIMEOUT') {
      throw stopTimeout(server, timeoutMs, error)
    }
    // The control socket can close while cleanup is still running.
    if (!(error instanceof SidegresError && error.code === 'NOT_RUNNING')) {
      throw error
    }
  }
  while (!await server.isClosed()) {
    const remaining = deadline - now()
    if (remaining <= 0) {
      throw stopTimeout(server, timeoutMs)
    }
    await wait(Math.min(POLL_MS, remaining))
  }
  return { pid }
}

const timeoutSchema = z.union([
  z.undefined(),
  msString,
])

export async function stop(args: Record<string, unknown>) {
  const timeout = timeoutSchema.safeParse(args.timeout)
  if (!timeout.success) {
    throw new SidegresError('CONFIG_INVALID', `Invalid settings:\n  --timeout: ${timeout.error.issues[0]?.message ?? 'invalid'}`)
  }
  const timeoutMs = timeout.data ?? DEFAULT_STOP_TIMEOUT_MS
  const target = await resolveTarget(args)
  const { pid } = await withServerOrOffline(target, {
    // No offline handler: a stopped home is NOT_RUNNING without ever being acquired.
    online: server => stopServer(server, timeoutMs),
  })
  process.stdout.write(`stopped (pid ${pid})\n`)
}
