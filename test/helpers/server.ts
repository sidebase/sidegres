import type { CreateServerOptions, SidegresServer, StatusResult } from '../../src/index.ts'
import { vi } from 'vitest'
import { createServer } from '../../src/createServer.ts'

export const TEST_BORROW_AFTER_MS = 600

export function startTestServer(options: CreateServerOptions = {}) {
  return createServer({
    dataDir: 'memory://',
    port: 0,
    hosts: ['127.0.0.1'],
    ...options,
    prisma: { borrowAfterMs: TEST_BORROW_AFTER_MS, ...options.prisma },
  })
}

/** Polls `server.status()` until `check` passes. */
export async function waitForStatus(server: SidegresServer, check: (status: StatusResult) => void, timeout = 10_000) {
  await vi.waitFor(async () => check(await server.status()), { timeout, interval: 20 })
}
