const LOOPBACK_HOSTS = new Set(['::1', 'localhost'])

export function isLoopback(host: string) {
  return LOOPBACK_HOSTS.has(host) || /^127(?:\.\d{1,3}){3}$/.test(host)
}
