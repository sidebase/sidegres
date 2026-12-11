import type { ArgsDef } from 'citty'

export const DEFAULT_STOP_TIMEOUT_MS = 10_000

/** Flags shared by every command. No defaults: an unset flag must stay `undefined` for config precedence. */
export const globalArgs = {
  'dir': { type: 'string', description: 'Home directory (default ./.sidegres)', valueHint: 'path' },
  'data-dir': { type: 'string', description: 'Postgres data directory; memory:// = in memory', valueHint: 'path' },
  'config': { type: 'string', description: 'Config file (default ./sidegres.config.{ts,mjs,js})', valueHint: 'path' },
  'log-level': { type: 'string', description: 'silent, error, warn, info, debug', valueHint: 'level' },
  'debug': { type: 'boolean', description: 'Same as --log-level debug' },
  'yes': { type: 'boolean', alias: 'y', description: 'Skip confirmations' },
} satisfies ArgsDef

export const addressArgs = {
  port: {
    type: 'string',
    alias: 'p',
    description: 'Address a running server by its port (needed for --memory servers)',
    valueHint: 'n',
  },
} satisfies ArgsDef
