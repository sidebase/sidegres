import { Buffer } from 'node:buffer'
import { describe, expect, it, vi } from 'vitest'
import { cstr, FrontendMessageType, int32, message, sync, TARGET_STATEMENT } from '../../../src/protocol/index.ts'
import { bindAndExecute, int16, parse } from '../../helpers/wire.ts'
import { useTestServer } from './context.ts'

async function listening(query: (sql: string) => Promise<{ rows: Array<Array<string | null>> }>) {
  return (await query('select pg_listening_channels() order by 1')).rows.map(([channel]) => channel)
}

// One PGlite session serves every connection: notifications between connections are not delivered (docs/differences.md).
describe('server: LISTEN and NOTIFY', () => {
  const { connect } = useTestServer()

  it('does not hand a notifier that does not listen its own notification', async () => {
    const listener = await connect()
    const notifier = await connect()
    await listener.query('listen jobs')
    expect((await notifier.query(`notify jobs, 'one'`)).errors).toEqual([])
    expect((await notifier.query(`select pg_notify('jobs', 'two')`)).errors).toEqual([])
    expect(notifier.notifications).toEqual([])
    await listener.query('unlisten jobs')
  })

  it('delivers a notification to a connection that listens and notifies itself, with its own pid', async () => {
    const client = await connect()
    await client.query('listen jobs; listen "Mixed"')
    await client.query(`notify jobs, 'one'; notify "Mixed", 'two'; notify other, 'three'`)
    expect(client.notifications).toEqual([
      { processId: client.processId, channel: 'jobs', payload: 'one' },
      { processId: client.processId, channel: 'Mixed', payload: 'two' },
    ])
    await client.query('unlisten *')
  })

  it('unlistens the channels of a closed connection that no other connection listens to', async () => {
    const first = await connect()
    const second = await connect()
    const observer = await connect()
    await first.query('listen shared; listen solo')
    await second.query('listen shared')
    first.close()
    await vi.waitFor(async () => {
      expect(await listening(sql => observer.query(sql))).toEqual(['shared'])
    })
    second.close()
    await vi.waitFor(async () => {
      expect(await listening(sql => observer.query(sql))).toEqual([])
    })
  })

  it('keeps a channel another connection listens to when one connection unlistens it', async () => {
    const first = await connect()
    const second = await connect()
    await first.query('listen shared')
    await second.query('listen shared; listen own')
    await first.query('unlisten shared')
    expect(await listening(sql => first.query(sql))).toEqual(['own', 'shared'])
    await first.query('listen shared')
    await first.query('unlisten *')
    expect(await listening(sql => first.query(sql))).toEqual(['own', 'shared'])
    await second.query(`notify shared, 'mine'`)
    expect(second.notifications).toEqual([
      { processId: second.processId, channel: 'shared', payload: 'mine' },
    ])
    expect(first.notifications).toEqual([])
    await second.query('unlisten *')
    expect(await listening(sql => second.query(sql))).toEqual([])
  })

  it('unlistens on DISCARD ALL', async () => {
    const client = await connect()
    await client.query('listen gone')
    await client.query('discard all')
    expect(await listening(sql => client.query(sql))).toEqual([])
  })

  it('tracks LISTEN and UNLISTEN run through Parse and a later Execute', async () => {
    const first = await connect()
    const second = await connect()
    await first.query('listen shared')
    expect((await second.send(Buffer.concat([
      parse('u', 'unlisten shared'),
      sync(),
    ]))).errors).toEqual([])
    expect((await second.send(Buffer.concat([
      parse('l', 'listen ext'),
      sync(),
    ]))).errors).toEqual([])
    // Prepared only: nothing changed yet.
    expect(await listening(sql => second.query(sql))).toEqual(['shared'])
    expect((await second.send(Buffer.concat([
      bindAndExecute('l'),
      sync(),
    ]))).errors).toEqual([])
    expect((await second.send(Buffer.concat([
      bindAndExecute('u'),
      sync(),
    ]))).errors).toEqual([])
    expect(await listening(sql => second.query(sql))).toEqual(['ext', 'shared'])
    await second.query(`notify ext, 'mine'`)
    expect(second.notifications).toEqual([
      { processId: second.processId, channel: 'ext', payload: 'mine' },
    ])
    second.close()
    await vi.waitFor(async () => {
      expect(await listening(sql => first.query(sql))).toEqual(['shared'])
    })
    await first.query('unlisten *')
  })

  it('tracks a LISTEN executed from a portal whose statement was closed after Bind', async () => {
    const listener = await connect()
    const observer = await connect()
    expect((await listener.send(Buffer.concat([
      parse('l', 'listen bound_then_closed'),
      message(FrontendMessageType.Bind, cstr('p'), cstr('l'), int16(0), int16(0), int16(0)),
      message(FrontendMessageType.Close, Buffer.from(TARGET_STATEMENT), cstr('l')),
      message(FrontendMessageType.Execute, cstr('p'), int32(0)),
      sync(),
    ]))).errors).toEqual([])
    expect(await listening(sql => observer.query(sql))).toEqual(['bound_then_closed'])
    listener.close()
    await vi.waitFor(async () => {
      expect(await listening(sql => observer.query(sql))).toEqual([])
    })
  })

  it('applies LISTEN and UNLISTEN only when their transaction commits', async () => {
    const client = await connect()
    await client.query('listen kept')
    await client.query('begin; unlisten kept; rollback')
    await client.query('begin')
    await client.query('unlisten kept')
    await client.query('select 1 / 0')
    await client.query('rollback')
    await client.query('listen failed; select 1 / 0')
    await client.query('begin; listen later')
    await client.query(`notify later, 'in'`)
    expect(client.notifications).toEqual([])
    await client.query('commit')
    expect(await listening(sql => client.query(sql))).toEqual(['kept', 'later'])
    await client.query(`notify kept, 'k'`)
    expect(client.notifications).toEqual([
      { processId: client.processId, channel: 'later', payload: 'in' },
      { processId: client.processId, channel: 'kept', payload: 'k' },
    ])
    client.close()
    const observer = await connect()
    await vi.waitFor(async () => {
      expect(await listening(sql => observer.query(sql))).toEqual([])
    })
  })

  it('leaves notifications of a channel no connection is known to listen to with the notifier', async () => {
    const client = await connect()
    await client.query(`do $$ begin execute 'listen dox'; end $$`)
    await client.query(`notify dox, 'hidden'`)
    expect(client.notifications).toEqual([
      { processId: client.processId, channel: 'dox', payload: 'hidden' },
    ])
    await client.query('unlisten dox')
  })

  it('truncates channel names like Postgres', async () => {
    const long = `${'é'.repeat(31)}abc`
    const truncated = `${'é'.repeat(31)}a`
    const client = await connect()
    const other = await connect()
    await client.query(`listen "${long}"`)
    await other.query(`listen "${truncated}"`)
    expect(await listening(sql => client.query(sql))).toEqual([truncated])
    await client.query(`unlisten "${truncated}x"`)
    // Still listened to by `other`.
    expect(await listening(sql => client.query(sql))).toEqual([truncated])
    await other.query(`notify "${long}", 'p'`)
    expect(other.notifications).toEqual([
      { processId: other.processId, channel: truncated, payload: 'p' },
    ])
    await other.query('unlisten *')
    expect(await listening(sql => client.query(sql))).toEqual([])
  })

  it('applies LISTEN at COMMIT AND CHAIN and drops it at the ROLLBACK of the chained transaction', async () => {
    const client = await connect()
    await client.query('begin; listen chained_kept; commit and chain; listen chained_gone')
    await client.query('rollback')
    expect(await listening(sql => client.query(sql))).toEqual(['chained_kept'])
    await client.query(`notify chained_kept, 'k'`)
    expect(client.notifications).toEqual([
      { processId: client.processId, channel: 'chained_kept', payload: 'k' },
    ])
    await client.query('unlisten *')
  })

  it('drops LISTEN at ROLLBACK AND CHAIN and applies the chained transaction\'s at COMMIT', async () => {
    const client = await connect()
    await client.query('begin; listen chain_gone')
    await client.query('rollback and chain')
    await client.query('listen chain_kept; commit')
    expect(await listening(sql => client.query(sql))).toEqual(['chain_kept'])
    await client.query('unlisten *')
  })

  it('follows COMMIT and ROLLBACK inside one simple query', async () => {
    const client = await connect()
    await client.query('begin; listen mixed_gone; rollback; listen mixed_kept')
    await client.query('begin; listen mixed_both; commit; listen mixed_failed; select 1 / 0')
    expect(await listening(sql => client.query(sql))).toEqual(['mixed_both', 'mixed_kept'])
    await client.query(`notify mixed_kept, 'a'; notify mixed_both, 'b'`)
    expect(client.notifications.map(({ channel }) => channel)).toEqual(['mixed_kept', 'mixed_both'])
    client.close()
    const observer = await connect()
    await vi.waitFor(async () => {
      expect(await listening(sql => observer.query(sql))).toEqual([])
    })
  })
})
