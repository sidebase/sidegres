/** Defaults shared by the config resolver and `createServer`; no folder imports another for them. */
export const MEMORY_DATA_DIR = 'memory://'
export const DEFAULT_PORT = 5432
export const DEFAULT_HOSTS: readonly string[] = Object.freeze(['127.0.0.1', '::1'])
export const DEFAULT_HOME_DIR_NAME = '.sidegres'
export const MAIN_DATABASE_NAME = 'postgres'
export const DEFAULT_SHADOW_DATABASE = 'prisma-shadow'
export const DEFAULT_BORROW_AFTER_MS = 0
export const DEFAULT_LOCK_TIMEOUT_MS = 0
/** Same default as Postgres `max_connections`. */
export const DEFAULT_MAX_CONNECTIONS = 100
export const WAL_FLUSH_INTERVAL_MS = 1000
