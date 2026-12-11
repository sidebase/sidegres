import type { Server } from 'node:net'

/**
 * A listening server emits `error` when accepting a connection fails (e.g. EMFILE). Without a listener that error ends the
 * process; like Postgres, report it and keep serving.
 */
export function reportAcceptErrors(server: Server, report: (message: string) => void) {
  server.on('error', error => report(error.message))
}
