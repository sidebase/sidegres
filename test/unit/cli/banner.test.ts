import type { BannerInfo } from '../../../src/cli/ui/banner.ts'
import { stripVTControlCharacters } from 'node:util'
import { describe, expect, it } from 'vitest'
import { listeningLine, renderBanner, renderStartOutput, renderStartScreen } from '../../../src/cli/ui/banner.ts'

const CWD = '/work/app'

function info(patch: Partial<BannerInfo> = {}): BannerInfo {
  return {
    toolVersion: '0.1.0',
    pgVersion: '18.1',
    pgliteVersion: '0.5.17',
    port: 5432,
    hosts: ['127.0.0.1', '::1'],
    url: 'postgres://postgres@localhost:5432/postgres',
    shadowUrl: 'postgres://postgres@localhost:5432/prisma-shadow',
    dataDir: '/work/app/.sidegres/data',
    extensions: ['pg_trgm'],
    synchronousCommit: false,
    borrowAfterMs: 0,
    lockTimeoutMs: 0,
    ...patch,
  }
}

const plain = { cwd: CWD, interactive: true, color: false }

describe('banner', () => {
  it('renders view V1 in plain mode', () => {
    expect(renderBanner(info(), plain).join('\n')).toMatchInlineSnapshot(`
      "sidegres 0.1.0  ·  Postgres 18.1 (PGlite 0.5.17)

        data        ./.sidegres/data
        listening   127.0.0.1:5432, [::1]:5432
        extensions  pg_trgm

        DATABASE_URL         postgres://postgres@localhost:5432/postgres
        DIRECT_DATABASE_URL  postgres://postgres@localhost:5432/postgres
        SHADOW_DATABASE_URL  postgres://postgres@localhost:5432/prisma-shadow

        press h for help, q to quit"
    `)
  })

  it('renders memory mode, no shadow, non-default settings and an exposed host', () => {
    const lines = renderBanner(info({
      dataDir: 'memory://',
      shadowUrl: null,
      extensions: [],
      hosts: ['0.0.0.0'],
      synchronousCommit: true,
      borrowAfterMs: 1000,
      lockTimeoutMs: 5000,
    }), { ...plain, interactive: false })
    expect(lines.join('\n')).toMatchInlineSnapshot(`
      "sidegres 0.1.0  ·  Postgres 18.1 (PGlite 0.5.17)

        data       in memory
        listening  0.0.0.0:5432
        settings   sync commit on, transaction borrowing after 1000 ms, lock timeout 5000 ms

        DATABASE_URL         postgres://postgres@localhost:5432/postgres
        DIRECT_DATABASE_URL  postgres://postgres@localhost:5432/postgres"
    `)
  })

  it('adds the seed row and keeps the footer', () => {
    const lines = renderBanner(info({ seed: 'acme/app-testdata v2026.12.02-28e8e01 · refreshed' }), plain)
    expect(lines).toContain('  seed        acme/app-testdata v2026.12.02-28e8e01 · refreshed')
    expect(lines.at(-1)).toBe('  press h for help, t seed, q to quit')
    expect(renderBanner(info({ seed: 'acme/app-testdata · not seeded' }), { ...plain, interactive: false }).join('\n')).not.toContain('press h')
  })

  it('keeps a long seed row on one line, like before the start screen', () => {
    const lines = renderBanner(info({ seed: 'local:/srv/sidegres/example-project/data/samples/pg/fixture local-full-review' }), plain)
    expect(lines).toContain('  seed        local:/srv/sidegres/example-project/data/samples/pg/fixture local-full-review')
  })

  it('shows paths outside the working directory as absolute', () => {
    const lines = renderBanner(info({ dataDir: '/srv/pg' }), plain)
    expect(lines).toContain('  data        /srv/pg')
    const windows = renderBanner(info({ dataDir: 'D:/pg' }), { ...plain, cwd: 'C:/work' })
    expect(windows).toContain('  data        D:/pg')
  })

  it('adds colour only as decoration', () => {
    const coloured = renderBanner(info(), { ...plain, color: true }).join('\n')
    expect(coloured).toContain('\u001B[')
    expect(stripVTControlCharacters(coloured)).toBe(renderBanner(info(), plain).join('\n'))
  })
})

describe('framed start screen (interactive terminal)', () => {
  const framed = { cwd: plain.cwd, color: false }

  it('uses the guide frame: ┌ title, │ rows and blanks, └ footer', () => {
    expect(renderStartScreen(info(), framed).join('\n')).toMatchInlineSnapshot(`
      "┌  sidegres 0.1.0  ·  Postgres 18.1 (PGlite 0.5.17)
      │
      │  data        ./.sidegres/data
      │  listening   127.0.0.1:5432, [::1]:5432
      │  extensions  pg_trgm
      │
      │  DATABASE_URL         postgres://postgres@localhost:5432/postgres
      │  DIRECT_DATABASE_URL  postgres://postgres@localhost:5432/postgres
      │  SHADOW_DATABASE_URL  postgres://postgres@localhost:5432/prisma-shadow
      │
      └  Enter actions · h help · q quit"
    `)
  })

  it('continues the frame of a block above; wraps detail values at slashes, never URLs', () => {
    const lines = renderStartScreen(info({ seed: 'local:/srv/sidegres/example-project/data/samples/pg/fixture local-full-review' }), { ...framed, columns: 50, after: true })
    expect(lines.slice(0, 3)).toEqual(['│', '◇  sidegres 0.1.0  ·  Postgres 18.1 (PGlite', '│  0.5.17)'])
    expect(lines).toContain('│  seed        local:/srv/sidegres/')
    expect(lines).toContain('│              example-project/data/samples/pg/')
    // One spare column, like every other frame.
    expect(lines.every(line => line.length <= 49 || line.includes('postgres://'))).toBe(true)
    expect(lines).toContain('│  DATABASE_URL         postgres://postgres@localhost:5432/postgres')
  })

  it('shows the status section after the URLs, then the footer', () => {
    const lines = renderStartScreen(info(), {
      ...framed,
      status: ['  uptime       5s', '  connections  0'],
    })
    expect(lines.slice(-6)).toEqual([
      '│  SHADOW_DATABASE_URL  postgres://postgres@localhost:5432/prisma-shadow',
      '│',
      '│  uptime       5s',
      '│  connections  0',
      '│',
      '└  Enter actions · h help · q quit',
    ])
  })
})

describe('start output', () => {
  it('ends with the listening line when stdout is not a TTY', () => {
    const lines = renderStartOutput(info({ port: 6543 }), { ...plain, logLevel: 'info', isTTY: false })
    expect(lines.at(-1)).toBe('listening on port 6543')
    expect(lines[0]).toContain('sidegres 0.1.0')
  })

  it('omits the listening line on a TTY, where the banner row shows it', () => {
    const lines = renderStartOutput(info({ port: 6543 }), { ...plain, logLevel: 'info', isTTY: true })
    expect(lines).toEqual(renderBanner(info({ port: 6543 }), plain))
    expect(lines.join('\n')).not.toContain('listening on port')
  })

  it('prints only the listening line when silent, TTY or not', () => {
    expect(renderStartOutput(info(), { ...plain, logLevel: 'silent', isTTY: false })).toEqual(['listening on port 5432'])
    expect(renderStartOutput(info(), { ...plain, logLevel: 'silent', isTTY: true })).toEqual(['listening on port 5432'])
  })

  it('keeps the listening line format stable', () => {
    expect(listeningLine(0)).toBe('listening on port 0')
  })
})
