import type { LogLevel } from '../../../src/config/index.ts'
import type { SidegresServer } from '../../../src/index.ts'
import type { Logger } from '../../../src/logger.ts'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startTestServer } from '../../helpers/server.ts'

function recordingLogger() {
  const debug: string[] = []
  let level: LogLevel = 'debug'
  const logger: Logger = {
    get level() {
      return level
    },
    debug: message => debug.push(message),
    info: () => {},
    warn: () => {},
    error: () => {},
  }
  return {
    logger,
    debug,
    setLevel: (next: LogLevel) => {
      level = next
    },
  }
}

describe('server: debug connect and query lines', () => {
  const recorder = recordingLogger()
  let server: SidegresServer

  beforeAll(async () => {
    server = await startTestServer({ logger: recorder.logger })
  })

  afterAll(async () => {
    await server.close()
  })

  async function connect() {
    const client = new pg.Client({
      host: '127.0.0.1',
      port: server.port,
      user: 'postgres',
      database: 'postgres',
      application_name: 'load-test',
    })
    await client.connect()
    return client
  }

  it('logs the connect and one line per query, without parameter values', async () => {
    recorder.setLevel('debug')
    recorder.debug.length = 0
    const client = await connect()
    await client.query('CREATE TABLE load_test (id serial PRIMARY KEY, note text)')
    await client.query('INSERT INTO load_test (note) VALUES ($1)', ['secret-value'])
    await client.end()
    await vi.waitFor(() => expect(recorder.debug.some(line => line.endsWith('disconnected'))).toBe(true))

    const id = /^\[#(\d+)\]/.exec(recorder.debug.find(line => line.includes('connected · ')) ?? '')?.[1]
    const own = recorder.debug.filter(line => line.startsWith(`[#${id}] `)).map(line => line.replace(/\] \d+ms /, '] Nms '))
    expect(own).toEqual([
      `[#${id}] connected · load-test · main`,
      `[#${id}] Nms CREATE TABLE load_test (id serial PRIMARY KEY, note text)`,
      `[#${id}] Nms INSERT INTO load_test (note) VALUES ($1)`,
      `[#${id}] disconnected`,
    ])
    expect(recorder.debug.join('\n')).not.toContain('secret-value')
  })

  it('logs nothing new at info level', async () => {
    recorder.setLevel('info')
    recorder.debug.length = 0
    const client = await connect()
    await client.query('SELECT $1::int AS n', [1])
    await client.end()
    await vi.waitFor(() => expect(recorder.debug.some(line => line.endsWith('disconnected'))).toBe(true))
    expect(recorder.debug.filter(line => / connected · |\] \d+ms /.test(line))).toEqual([])
  })
})
