import process from 'node:process'

/** Slack for comparing a record's start time with this process's start (`process.uptime()` rounding). */
const OWN_PID_TOLERANCE_MS = 1000

/** `EPERM` counts as alive: the process exists but belongs to another user. */
export function isProcessAlive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  }
  catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM'
  }
}

export interface ProcessDeps {
  isAlive?: (pid: number) => boolean
}

/**
 * A record (`server.json`, registry entry, takeover guard) is stale if its pid is dead.
 * The own pid is stale only if the record is older than this process: a container restart can reuse the pid.
 */
export function isStaleRecord(record: { pid: number, startedAt: string }, deps: ProcessDeps = {}) {
  if (record.pid === process.pid) {
    const processStartMs = Date.now() - process.uptime() * 1000
    return Date.parse(record.startedAt) < processStartMs - OWN_PID_TOLERANCE_MS
  }
  return !(deps.isAlive ?? isProcessAlive)(record.pid)
}

export function errorCode(error: unknown) {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}
