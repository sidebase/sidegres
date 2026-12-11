import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { cstr, FrontendMessageType, message, sync, TARGET_STATEMENT, TransactionStatus } from '../../../src/protocol/index.ts'
import { startTestServer, TEST_BORROW_AFTER_MS } from '../../helpers/server.ts'
import { bindAndExecute, parse, WireClient } from '../../helpers/wire.ts'
import { useTestServer } from './context.ts'

describe('server: statement names', () => {
  const { connect } = useTestServer()

  it('keeps prepared statements of different connections apart', async () => {
    const a = await connect()
    const b = await connect()
    expect((await a.send(Buffer.concat([
      parse('s0', 'SELECT 1'),
      sync(),
    ]))).errors).toEqual([])
    // Same name on another connection, then what Prisma sends in pgbouncer mode.
    expect((await b.send(Buffer.concat([
      parse('s0', 'SELECT 2'),
      sync(),
    ]))).errors).toEqual([])
    expect((await b.query('DEALLOCATE ALL')).errors).toEqual([])

    expect(await a.send(Buffer.concat([
      bindAndExecute('s0'),
      sync(),
    ]))).toEqual({
      rows: [
        ['1'],
      ],
      errors: [],
      status: TransactionStatus.Idle,
    })
    expect((await b.send(Buffer.concat([
      bindAndExecute('s0'),
      sync(),
    ]))).errors).toHaveLength(1)
  })

  it('describes and closes prepared statements by their own name', async () => {
    const a = await connect()
    const b = await connect()
    await a.send(Buffer.concat([
      parse('s0', 'SELECT 1'),
      sync(),
    ]))
    await b.send(Buffer.concat([
      parse('s0', 'SELECT 2'),
      sync(),
    ]))
    const describe = message(FrontendMessageType.Describe, Buffer.from(TARGET_STATEMENT), cstr('s0'))
    const close = message(FrontendMessageType.Close, Buffer.from(TARGET_STATEMENT), cstr('s0'))
    expect((await a.send(Buffer.concat([
      describe,
      close,
      sync(),
    ]))).errors).toEqual([])

    expect((await a.send(Buffer.concat([
      bindAndExecute('s0'),
      sync(),
    ]))).errors).toHaveLength(1)
    expect((await b.send(Buffer.concat([
      bindAndExecute('s0'),
      sync(),
    ]))).rows).toEqual([
      ['2'],
    ])
  })
})

describe('server: unnamed prepared statements', () => {
  it.each([0, TEST_BORROW_AFTER_MS])('keeps the statement across Sync and other clients with borrowing threshold %i', async (borrowAfterMs) => {
    const server = await startTestServer({
      prisma: { borrowAfterMs },
    })
    try {
      const a = await WireClient.connect(server.port)
      const b = await WireClient.connect(server.port)
      const prepare = (client: WireClient, sql: string) => client.send(Buffer.concat([
        parse('', sql),
        sync(),
      ]))
      const execute = (client: WireClient) => client.send(Buffer.concat([
        bindAndExecute(''),
        sync(),
      ]))

      expect((await prepare(a, 'SELECT 1')).errors).toEqual([])
      expect((await prepare(b, 'SELECT 2')).errors).toEqual([])
      expect((await execute(a)).rows).toEqual([
        ['1'],
      ])
      expect((await execute(b)).rows).toEqual([
        ['2'],
      ])

      expect((await prepare(a, 'SELECT 3')).errors).toEqual([])
      expect((await execute(a)).rows).toEqual([
        ['3'],
      ])
      expect((await b.query('SELECT 4')).rows).toEqual([
        ['4'],
      ])
      expect((await execute(b)).errors).toHaveLength(1)
      expect(b.errorCodes.at(-1)).toBe('26000')

      expect((await prepare(b, 'SELECT 5')).errors).toEqual([])
      const close = message(FrontendMessageType.Close, Buffer.from(TARGET_STATEMENT), cstr(''))
      expect((await b.send(Buffer.concat([
        close,
        sync(),
      ]))).errors).toEqual([])
      expect((await execute(b)).errors).toHaveLength(1)
      expect((await execute(a)).rows).toEqual([
        ['3'],
      ])

      const start = a.received.length
      expect((await prepare(a, `SELECT 6 AS "${'x'.repeat(64)}"`)).errors).toEqual([])
      expect(a.received.slice(start)).toEqual(['N', '1', 'Z'])
      expect((await prepare(a, 'SELECT 7')).errors).toEqual([])
      expect((await execute(a)).rows).toEqual([
        ['7'],
      ])

      expect((await prepare(a, 'SELECT )')).errors).toHaveLength(1)
      expect((await execute(a)).errors).toHaveLength(1)
      expect(a.errorCodes.at(-1)).toBe('26000')
    }
    finally {
      await server.close()
    }
  })
})
