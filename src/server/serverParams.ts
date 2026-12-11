import type { InjectedInstance, PGliteInstance } from '../database/index.ts'
import { MAIN_DATABASE_NAME } from '../defaults.ts'

const LOCAL_HOSTS = new Set([
  '127.0.0.1',
  '::1',
  'localhost',
  '0.0.0.0',
  '::',
])
const SERVER_PARAMETERS_SQL = `SELECT name, setting FROM pg_settings WHERE name IN ('server_version', 'server_encoding', 'client_encoding', 'DateStyle', 'IntervalStyle', 'TimeZone', 'integer_datetimes', 'standard_conforming_strings')`

/** ParameterStatus values for the wire server, read from the instance. */
export async function readServerParams(instance: PGliteInstance | InjectedInstance): Promise<Record<string, string>> {
  const settings = await instance.pglite.query<{ name: string, setting: string }>(SERVER_PARAMETERS_SQL)
  const serverParams = Object.fromEntries(settings.rows.map(row => [row.name, row.setting]))
  serverParams.client_encoding = 'UTF8'
  return serverParams
}

function urlHost(hosts: readonly string[]) {
  const first = hosts[0]
  if (!first || hosts.some(host => LOCAL_HOSTS.has(host))) {
    return 'localhost'
  }
  return first.includes(':')
    ? `[${first}]`
    : first
}

/** `host` as it goes into a URL (IPv6 in brackets). */
export function databaseUrl(host: string, port: number, database: string = MAIN_DATABASE_NAME): string {
  return `postgres://postgres@${host}:${port}/${encodeURIComponent(database)}`
}

export function urls(port: number, hosts: readonly string[], shadowDatabase: string | false): { url: string, shadowUrl: string | null } {
  const host = urlHost(hosts)
  return {
    url: databaseUrl(host, port),
    shadowUrl: shadowDatabase === false
      ? null
      : databaseUrl(host, port, shadowDatabase),
  }
}
