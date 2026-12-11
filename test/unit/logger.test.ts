import type { LogLevel } from '../../src/config/index.ts'
import type { Logger } from '../../src/logger.ts'
import { describe, expect, it } from 'vitest'
import { logsDebug, silentLogger } from '../../src/logger.ts'

function logger(level?: LogLevel): Logger {
  const noop = () => {}
  return {
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    ...(level === undefined
      ? {}
      : { level }),
  }
}

describe('logsDebug', () => {
  it('is true for an unknown level and debug, false otherwise', () => {
    expect(logsDebug(logger())).toBe(true)
    expect(logsDebug(logger('debug'))).toBe(true)
    expect(logsDebug(logger('info'))).toBe(false)
    expect(logsDebug(logger('warn'))).toBe(false)
    expect(logsDebug(logger('silent'))).toBe(false)
    expect(logsDebug(silentLogger)).toBe(false)
  })
})
