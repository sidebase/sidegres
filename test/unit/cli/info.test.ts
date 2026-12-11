import type { StatusResult } from '../../../src/index.ts'
import stringWidth from 'fast-string-width'
import { describe, expect, it } from 'vitest'
import { fitWidth, formatDuration, renderBusy, renderInfo, renderSeedBlock, renderStatusRows } from '../../../src/cli/ui/info.ts'
import { formatTimestamp } from '../../../src/cli/ui/seed.ts'

const NOW = Date.parse('2026-11-27T12:00:00.000Z')

function status(patch: Partial<StatusResult> = {}): StatusResult {
  return {
    running: true,
    server: {
      pid: 4242,
      mode: 'server',
      port: 5432,
      hosts: ['127.0.0.1', '::1'],
      controlSocket: '/tmp/sidegres/abc.sock',
      startedAt: '2026-11-27T11:00:00.000Z',
      toolVersion: '0.1.0',
      pgMajor: '18',
      uptimeMs: 3_725_000,
    },
    url: 'postgres://postgres@localhost:5432/postgres',
    shadowUrl: 'postgres://postgres@localhost:5432/prisma-shadow',
    connections: [],
    lock: {
      owner: null,
      heldMs: 0,
      waiting: 0,
      waitingInternal: [],
    },
    capture: null,
    snapshots: [],
    ...patch,
  }
}

describe('info view', () => {
  it('renders an idle server', () => {
    expect(renderInfo(status(), { now: NOW }).join('\n')).toMatchInlineSnapshot(`
      "sidegres 0.1.0 running  ·  pid 4242  ·  up 1h 2m

        DATABASE_URL         postgres://postgres@localhost:5432/postgres
        DIRECT_DATABASE_URL  postgres://postgres@localhost:5432/postgres
        SHADOW_DATABASE_URL  postgres://postgres@localhost:5432/prisma-shadow

        listening  127.0.0.1:5432, [::1]:5432
        lock       free
        capture    none
        snapshots  none

        connections (0)"
    `)
  })

  it('renders connections, the lock holder and waiters', () => {
    const lines = renderInfo(status({
      shadowUrl: null,
      lock: {
        owner: '#1',
        heldMs: 12_500,
        waiting: 2,
        waitingInternal: [],
      },
      snapshots: [
        { name: 'before-demo', createdAt: '2026-11-27T10:00:00.000Z', sizeBytes: 1 },
      ],
      connections: [
        {
          id: 1,
          applicationName: 'prisma',
          database: 'main',
          transactionStatus: 'T',
          connectedAt: NOW - 65_000,
          lastSql: 'UPDATE posts\n   SET title = $1',
          isBorrowing: false,
        },
        {
          id: 2,
          applicationName: '',
          database: 'shadow',
          transactionStatus: 'I',
          connectedAt: NOW - 1000,
          lastSql: `SELECT ${'x'.repeat(200)}`,
          isBorrowing: true,
        },
      ],
    }), { now: NOW })
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "sidegres 0.1.0 running  ·  pid 4242  ·  up 1h 2m

        DATABASE_URL         postgres://postgres@localhost:5432/postgres
        DIRECT_DATABASE_URL  postgres://postgres@localhost:5432/postgres

        listening  127.0.0.1:5432, [::1]:5432
        lock       held by #1 for 12s, 2 waiting
        capture    none
        snapshots  before-demo

        connections (2)
          id  application  database  status           age    last statement
          #1  prisma       main      in transaction   1m 5s  UPDATE posts SET title = $1
          #2  -            shadow    idle, borrowing  1s     SELECT xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx…"
    `)
  })

  it('escapes control characters in client-supplied names', () => {
    const connection: StatusResult['connections'][number] = {
      id: 1,
      applicationName: 'evil\u001B]0;title\u0007\u009B2J',
      database: 'main',
      transactionStatus: 'I',
      connectedAt: NOW,
      lastSql: 'SELECT 1',
      isBorrowing: false,
    }
    const text = renderStatusRows(status({
      connections: [connection],
    }), { now: NOW, columns: 120, color: false }).join('\n')
    for (const control of ['\u001B', '\u0007', '\u009B'])
      expect(text).not.toContain(control)
    expect(text).toContain('evil\\u001b]0;title\\u0007\\u009b2J')
    expect(renderInfo(status({
      connections: [connection],
    }), { now: NOW }).join('\n')).toContain('evil\\u001b]0;title')
  })

  it('renders an active and an unreadable capture', () => {
    const active = renderInfo(status({
      capture: { baseline: '@capture', startedAt: '2026-11-27T11:30:00.000Z' },
    }), { now: NOW })
    expect(active).toContainEqual(expect.stringMatching(/^ {2}capture {4}active since \d\d:\d\d:\d\d \(2026-11-27T11:30:00\.000Z\)$/))
    const broken = renderInfo(status({ captureProblem: '/h/capture.json is not valid JSON' }), { now: NOW })
    expect(broken).toContain('  capture    unreadable, ignored: /h/capture.json is not valid JSON')
  })

  it('formats durations', () => {
    expect([
      0,
      59_999,
      60_000,
      3_599_000,
      3_600_000,
      90_000_000,
    ].map(formatDuration)).toEqual([
      '0s',
      '59s',
      '1m 0s',
      '59m 59s',
      '1h 0m',
      '1d 1h',
    ])
  })

  it('status section: uptime and connections; nothing else while idle', () => {
    expect(renderStatusRows(status(), { now: NOW, columns: 80, color: false })).toEqual([
      '  uptime       1h 2m',
      '  connections  0',
    ])
  })

  it('status section: debug logging shows as its own row', () => {
    expect(renderStatusRows(status(), {
      now: NOW,
      columns: 80,
      color: false,
      debug: true,
    })).toEqual([
      '  uptime       1h 2m',
      '  logging      debug',
      '  connections  0',
    ])
  })

  it('status section: lock, capture, snapshots and a running seed only when they apply; at most 5 connections', () => {
    const connections: StatusResult['connections'] = Array.from({ length: 7 }, (_, index) => ({
      id: index + 1,
      applicationName: `prisma-${index}`,
      database: 'main',
      transactionStatus: 'T',
      connectedAt: NOW - 2000,
      lastSql: 'SELECT 1',
      isBorrowing: index === 0,
    }))
    const busy = status({
      connections,
      lock: {
        owner: 'prisma-0',
        heldMs: 1500,
        waiting: 2,
        waitingInternal: [],
      },
      capture: { startedAt: '2026-11-27T11:30:00.000Z', baseline: '@capture' },
      snapshots: ['a', 'b'].map(name => ({ name, createdAt: '2026-11-27T11:00:00.000Z', sizeBytes: 1 })),
      seed: {
        ...seed(),
        running: {
          operation: 'refresh',
          phase: 'refresh',
          startedAt: new Date(NOW - 3000).toISOString(),
        },
      },
    })
    const lines = renderStatusRows(busy, { now: NOW, columns: 80, color: false })
    expect(lines.slice(0, 6)).toEqual([
      '  uptime       1h 2m',
      '  lock         held by prisma-0 for 1s, 2 waiting',
      expect.stringMatching(/^ {2}capture {6}active since \S+$/),
      '  snapshots    2',
      '  seeding      refresh (3s)',
      '  connections  7',
    ])
    expect(lines[6]).toBe('    id  application  database  status                     age')
    expect(lines[7]).toBe('    #1  prisma-0     main      in transaction, borrowing  2s')
    expect(lines).toHaveLength(13)
    expect(lines.at(-1)).toBe('    2 more · sidegres status')
    // Below 72 columns: three columns.
    expect(renderStatusRows(busy, { now: NOW, columns: 50, color: false })).toContain('    id  application  status')
  })

  it('cuts connection rows by display width, so wide characters never wrap the frame', () => {
    const connections: StatusResult['connections'] = [
      {
        id: 1,
        applicationName: `应用程序🚀${'漢字'.repeat(40)}`,
        database: 'main',
        transactionStatus: 'I',
        connectedAt: NOW,
        lastSql: 'SELECT 1',
        isBorrowing: false,
      },
    ]
    const lines = renderStatusRows(status({ connections }), { now: NOW, columns: 80, color: false })
    expect(lines.at(-1)?.endsWith('…')).toBe(true)
    expect(lines.every(line => stringWidth(line) <= 79)).toBe(true)
    expect(stringWidth(fitWidth('漢字漢字', 6))).toBe(5)
    expect(fitWidth('漢字漢字', 6)).toBe('漢字…')
    expect(fitWidth('a👩‍💻', 4)).toBe('a👩‍💻')
    expect(fitWidth('a👩‍💻b', 4)).toBe('a…')
  })

  it('describes a home held by an offline command', () => {
    const holder = {
      ...status().server,
      mode: 'offline' as const,
      port: null,
      controlSocket: null,
    }
    expect(renderBusy(holder, '/work/.sidegres', NOW)).toEqual(['a sidegres command (pid 4242) has been working on /work/.sidegres for 1h 0m; no server is running'])
  })
})

type SeedSummary = NonNullable<StatusResult['seed']>

function seed(patch: Partial<SeedSummary> = {}): SeedSummary {
  return {
    label: 'acme/app-testdata',
    version: 'v2026.12.02-28e8e01',
    seededAt: '2026-12-03T10:41:00.000Z',
    refreshedAt: '2026-12-10T08:02:00.000Z',
    stale: false,
    newerVersion: null,
    running: null,
    startupError: null,
    canRefresh: true,
    canReset: true,
    canUndo: false,
    canVerify: true,
    refreshParams: ['demo.target_date'],
    params: { 'demo.target_date': null, 'demo.label': 'x' },
    ...patch,
  }
}

describe('info view seed block', () => {
  const times = `seeded ${formatTimestamp('2026-12-03T10:41:00.000Z')} · refreshed ${formatTimestamp('2026-12-10T08:02:00.000Z')}`

  it('escapes control characters in label and versions', () => {
    const [head] = renderSeedBlock(seed({
      label: 'acme\u001B]0;x',
      version: 'v1\u001B[2J',
      newerVersion: 'v2\rforged',
    }), { now: NOW })
    expect(head).toBe('  seed       acme\\u001b]0;x v1\\u001b[2J (newer v2\\u000dforged)')
  })

  it('renders the full block with newer release, params and the running phase', () => {
    expect(renderSeedBlock(seed({
      newerVersion: 'v2026.12.09-1a2b3c4',
      running: {
        operation: 'seed.refresh',
        phase: 'after',
        startedAt: new Date(NOW - 12_000).toISOString(),
      },
    }), { now: NOW })).toEqual([
      '  seed       acme/app-testdata v2026.12.02-28e8e01 (newer v2026.12.09-1a2b3c4)',
      `             ${times} · stale no`,
      '             params demo.target_date = (default), demo.label = x',
      '             running: after (12s)',
    ])
  })

  it('drops the old version once the source changed', () => {
    expect(renderSeedBlock(seed({ label: 'local:./other', sourceChanged: true }), { now: NOW })[0]).toBe('  seed       local:./other')
  })

  it('says not seeded and failed at start', () => {
    const empty = {
      version: null,
      seededAt: null,
      refreshedAt: null,
      stale: null,
      params: {},
    }
    expect(renderSeedBlock(seed(empty), { now: NOW })).toEqual(['  seed       acme/app-testdata · not seeded'])
    expect(renderSeedBlock(seed({
      ...empty,
      startupError: { code: 'SEED_SOURCE_UNAVAILABLE', message: 'offline' },
    }), { now: NOW })).toEqual([
      '  seed       acme/app-testdata · failed at start: SEED_SOURCE_UNAVAILABLE',
    ])
    expect(renderSeedBlock(seed({
      stale: true,
      startupError: { code: 'SEED_FAILED', message: 'refresh failed' },
    }), { now: NOW })).toEqual([
      '  seed       acme/app-testdata v2026.12.02-28e8e01',
      `             ${times} · stale yes`,
      '             params demo.target_date = (default), demo.label = x',
      '             failed at start: SEED_FAILED',
    ])
  })

  it('appears after snapshots in renderInfo; absent without a seed', () => {
    const lines = renderInfo(status({
      seed: seed(),
    }), { now: NOW })
    expect(lines[lines.indexOf('  snapshots  none') + 1]).toBe('  seed       acme/app-testdata v2026.12.02-28e8e01')
    expect(renderInfo(status({ seed: null }), { now: NOW }).join('\n')).not.toContain('seed')
  })
})
