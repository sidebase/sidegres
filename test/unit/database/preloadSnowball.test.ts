import { describe, expect, it, vi } from 'vitest'
import { wrapInjected } from '../../../src/database/index.ts'

describe('dict_snowball preload', () => {
  it('logs a warning instead of failing engine start when the library does not load', async () => {
    const warn = vi.fn()
    const instance = await wrapInjected({
      closed: false,
      query: async () => ({ rows: [] }),
      exec: async (sql: string) => {
        if (sql.startsWith('LOAD'))
          throw new Error('could not access file "dict_snowball"')
      },
      execProtocolRaw: async () => new Uint8Array(),
      close: async () => {},
    }, { warn })
    expect(instance.sessionResetSql).toContain('RESET ALL')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not access file "dict_snowball"'))
  })
})
