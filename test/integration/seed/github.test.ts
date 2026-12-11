import type { FakeGh } from '../../helpers/github/fakeGh.ts'
import type { FakeGithubServer } from '../../helpers/github/server.ts'
import { once } from 'node:events'
import { chmod, readdir, readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import process from 'node:process'
import { join } from 'pathe'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { SidegresError } from '../../../src/errors.ts'
import { downloadAssets, exactTag, getRelease, LATEST_RELEASE } from '../../../src/seed/github.ts'
import { TOOL_VERSION } from '../../../src/version.ts'
import { createFakeGh } from '../../helpers/github/fakeGh.ts'
import { startFakeGithub } from '../../helpers/github/server.ts'
import { tempDirs } from '../home/helpers.ts'

const PUBLIC = 'acme/app-testdata'
const PRIVATE = 'acme/private-testdata'
const MANIFEST = '{"name":"demo"}'
const DATA = 'INSERT INTO demo VALUES (1);\n'.repeat(500)

const releases = {
  [PUBLIC]: {
    latest: 'v2',
    tags: {
      v1: { 'manifest.json': MANIFEST },
      v2: { 'manifest.json': MANIFEST, 'data.sql': DATA },
    },
  },
}
const EVIL = 'acme/evil-testdata'
const privateReleases = {
  ...releases,
  [PRIVATE]: {
    latest: 'v9',
    tags: {
      v9: { 'manifest.json': MANIFEST, 'data.sql': DATA },
    },
  },
  [EVIL]: {
    latest: '-D..',
    tags: {
      '-D..': { 'manifest.json': MANIFEST },
    },
  },
}

const dirs = tempDirs('seed-github')
let server: FakeGithubServer
let gh: FakeGh

async function rejection(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (caught: unknown) => caught)
  if (!(error instanceof SidegresError))
    throw new Error(`expected SidegresError, got ${String(error)}`)
  return error
}

async function ghCalls() {
  const raw = await readFile(gh.log, 'utf8').catch(() => '')
  return raw.split('\n').filter(line => line !== '').map((line): unknown => JSON.parse(line))
}

beforeAll(async () => {
  server = await startFakeGithub(releases)
  gh = await createFakeGh(await dirs.create('gh'), privateReleases)
})

beforeEach(() => {
  server.requests.length = 0
  server.statuses.clear()
  server.truncated.clear()
})

afterAll(async () => {
  await server.close()
  await dirs.cleanup()
})

describe('public releases', () => {
  it('resolves latest and a tag anonymously with the sidegres User-Agent', async () => {
    const latest = await getRelease(PUBLIC, LATEST_RELEASE, {
      apiBaseUrl: server.url,
      env: gh.missingEnv(),
    })
    expect(latest).toMatchObject({ repo: PUBLIC, tag: 'v2', via: 'api' })
    expect(latest.assets.map(asset => [asset.name, asset.size])).toEqual([
      ['manifest.json', MANIFEST.length],
      ['data.sql', DATA.length],
    ])
    expect((await getRelease(PUBLIC, exactTag('v1'), { apiBaseUrl: server.url })).tag).toBe('v1')
    expect(server.requests.map(request => request.path)).toEqual([
      `/repos/${PUBLIC}/releases/latest`,
      `/repos/${PUBLIC}/releases/tags/v1`,
    ])
    expect(server.requests.every(request => request.userAgent === `sidegres/${TOOL_VERSION}` && request.authorization === undefined)).toBe(true)
  })

  it('keeps a slow metadata response alive while data arrives', async () => {
    const body = await (await fetch(`${server.url}/repos/${PUBLIC}/releases/latest`)).text()
    const parts = 8
    const size = Math.ceil(body.length / parts)
    const slow = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      let sent = 0
      const timer = setInterval(() => {
        response.write(body.slice(sent * size, (sent + 1) * size))
        sent++
        if (sent === parts) {
          clearInterval(timer)
          response.end()
        }
      }, 100)
      response.on('close', () => clearInterval(timer))
    })
    slow.listen(0, '127.0.0.1')
    await once(slow, 'listening')
    const address = slow.address()
    try {
      if (address === null || typeof address === 'string')
        throw new Error('no port')
      const release = await getRelease(PUBLIC, LATEST_RELEASE, {
        apiBaseUrl: `http://127.0.0.1:${address.port}`,
        idleTimeoutMs: 300,
      })
      expect(release.tag).toBe('v2')
    }
    finally {
      slow.closeAllConnections()
      slow.close()
    }
  })

  it('streams assets with cumulative byte progress', async () => {
    const dir = await dirs.create('download')
    const release = await getRelease(PUBLIC, exactTag('v2'), { apiBaseUrl: server.url })
    const progress: [number, number, string][] = []
    await downloadAssets(release, ['manifest.json', 'data.sql'], dir, {
      env: gh.missingEnv(),
      onProgress: (done, total, asset) => progress.push([done, total, asset]),
    })
    expect(await readFile(join(dir, 'data.sql'), 'utf8')).toBe(DATA)
    expect(await readFile(join(dir, 'manifest.json'), 'utf8')).toBe(MANIFEST)
    const total = MANIFEST.length + DATA.length
    expect(progress.at(-1)).toEqual([total, total, 'data.sql'])
    expect(progress.every(([, t]) => t === total)).toBe(true)
    expect(progress.map(([done]) => done)).toEqual(progress.map(([done]) => done).toSorted((a, b) => a - b))
  })

  it('rejects an asset the release does not have', async () => {
    const release = await getRelease(PUBLIC, exactTag('v1'), { apiBaseUrl: server.url })
    const error = await rejection(downloadAssets(release, ['data.sql'], await dirs.create('missing')))
    expect(error.code).toBe('SEED_MANIFEST_INVALID')
    expect(error.message).toContain('data.sql')
  })

  it('reports 5xx and network errors as offline', async () => {
    server.statuses.set(`/repos/${PUBLIC}`, 502)
    const error = await rejection(getRelease(PUBLIC, LATEST_RELEASE, {
      apiBaseUrl: server.url,
      env: gh.env(),
    }))
    expect(error).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      details: { offline: true, status: 502 },
    })
    expect(await ghCalls()).toEqual([])

    const unreachable = await rejection(getRelease(PUBLIC, LATEST_RELEASE, { apiBaseUrl: 'http://127.0.0.1:1' }))
    expect(unreachable).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      details: { offline: true },
    })
  })

  it('stops an anonymous download once it passes the declared size', async () => {
    const release = await getRelease(PUBLIC, exactTag('v2'), { apiBaseUrl: server.url })
    const declared = 100
    const shrunk = {
      ...release,
      assets: release.assets.map(asset => asset.name === 'data.sql'
        ? { ...asset, size: declared }
        : asset),
    }
    const dir = await dirs.create('oversize')
    const error = await rejection(downloadAssets(shrunk, ['data.sql'], dir, {
      env: gh.missingEnv(),
    }))
    expect(error).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      details: { offline: false },
    })
    expect(error.message).toContain(`more than the ${declared} bytes`)
    expect((await stat(join(dir, 'data.sql'))).size).toBeLessThanOrEqual(declared)
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('reports a local write failure as a seed failure, not as GitHub being offline', async () => {
    const release = await getRelease(PUBLIC, exactTag('v2'), { apiBaseUrl: server.url })
    const dir = await dirs.create('readonly')
    await chmod(dir, 0o500)
    try {
      const error = await rejection(downloadAssets(release, ['data.sql'], dir, {
        env: gh.missingEnv(),
      }))
      expect(error).toMatchObject({
        code: 'SEED_FAILED',
        details: { phase: 'download' },
      })
      expect(error.message).toContain('Could not write data.sql')
    }
    finally {
      await chmod(dir, 0o700)
    }
  })

  it('reports a truncated asset download as offline', async () => {
    const release = await getRelease(PUBLIC, exactTag('v2'), { apiBaseUrl: server.url })
    server.truncated.add(`/download/${PUBLIC}/v2/data.sql`)
    const error = await rejection(downloadAssets(release, ['data.sql'], await dirs.create('truncated'), {
      env: gh.missingEnv(),
    }))
    expect(error).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      details: { offline: true },
    })
  })
})

describe.skipIf(process.platform === 'win32')('gh fallback', () => {
  it.each([401, 403, 404, 429])('uses gh api and gh release download after HTTP %i', async (status) => {
    server.statuses.set(`/repos/${PRIVATE}`, status)
    const before = (await ghCalls()).length
    const release = await getRelease(PRIVATE, LATEST_RELEASE, {
      apiBaseUrl: server.url,
      env: gh.env(),
    })
    expect(release).toMatchObject({ repo: PRIVATE, tag: 'v9', via: 'gh' })
    const dir = await dirs.create('private')
    const progress: number[] = []
    await downloadAssets(release, ['manifest.json', 'data.sql'], dir, {
      env: gh.env(),
      onProgress: done => progress.push(done),
    })
    expect((await readdir(dir)).sort()).toEqual(['data.sql', 'manifest.json'])
    expect(await readFile(join(dir, 'data.sql'), 'utf8')).toBe(DATA)
    expect(progress.at(-1)).toBe(MANIFEST.length + DATA.length)
    expect((await ghCalls()).slice(before)).toEqual([
      [
        'api',
        '--hostname',
        'github.com',
        '-H',
        'Accept: application/vnd.github+json',
        '--',
        `repos/${PRIVATE}/releases/latest`,
      ],
      [
        'release',
        'download',
        '-R',
        `github.com/${PRIVATE}`,
        '-p',
        'manifest.json',
        '-D',
        dir,
        '--clobber',
        '--',
        'v9',
      ],
      [
        'release',
        'download',
        '-R',
        `github.com/${PRIVATE}`,
        '-p',
        'data.sql',
        '-D',
        dir,
        '--clobber',
        '--',
        'v9',
      ],
    ])
  })

  it('falls back to gh when an anonymous asset download is refused', async () => {
    const release = await getRelease(PUBLIC, exactTag('v2'), { apiBaseUrl: server.url })
    server.statuses.set(`/download/${PUBLIC}/v2/data.sql`, 403)
    const dir = await dirs.create('asset-fallback')
    await downloadAssets(release, ['data.sql'], dir, {
      env: gh.env(),
    })
    expect(await readFile(join(dir, 'data.sql'), 'utf8')).toBe(DATA)
  })

  it('passes a tag through gh api unchanged', async () => {
    server.statuses.set(`/repos/${PRIVATE}`, 404)
    expect((await getRelease(PRIVATE, exactTag('v9'), {
      apiBaseUrl: server.url,
      env: gh.env(),
    })).tag).toBe('v9')
  })

  it('without gh asks to install it or make the repository public', async () => {
    server.statuses.set(`/repos/${PRIVATE}`, 404)
    const error = await rejection(getRelease(PRIVATE, LATEST_RELEASE, {
      apiBaseUrl: server.url,
      env: gh.missingEnv(),
    }))
    expect(error).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      details: { reason: 'gh-missing', offline: false },
    })
    expect(error.message).toContain('install the GitHub CLI or make the repository public')
  })

  it('with gh logged out hints gh auth login', async () => {
    server.statuses.set(`/repos/${PRIVATE}`, 404)
    const error = await rejection(getRelease(PRIVATE, LATEST_RELEASE, {
      apiBaseUrl: server.url,
      env: gh.env('auth'),
    }))
    expect(error).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      details: { reason: 'gh-auth' },
    })
    expect(error.message).toContain('gh auth login')
  })

  it('names repo and tag when the release is missing everywhere', async () => {
    const error = await rejection(getRelease(PUBLIC, exactTag('v404'), {
      apiBaseUrl: server.url,
      env: gh.env(),
    }))
    expect(error).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      details: {
        reason: 'not-found',
        repo: PUBLIC,
        tag: 'v404',
        offline: false,
      },
    })
    expect(error.message).toContain(`Release v404 not found in ${PUBLIC}`)
  })

  it('rejects a tag_name that gh would read as a flag', async () => {
    const before = (await ghCalls()).length
    const error = await rejection(getRelease(EVIL, LATEST_RELEASE, {
      apiBaseUrl: server.url,
      env: gh.env(),
    }))
    expect(error).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      details: { reason: 'http', repo: EVIL },
    })
    expect(error.message).toContain('unsupported tag name')
    expect((await ghCalls()).slice(before)).toEqual([
      [
        'api',
        '--hostname',
        'github.com',
        '-H',
        'Accept: application/vnd.github+json',
        '--',
        `repos/${EVIL}/releases/latest`,
      ],
    ])
  })

  it('reports a gh download of the wrong size as incomplete', async () => {
    server.statuses.set(`/repos/${PRIVATE}`, 404)
    const release = await getRelease(PRIVATE, exactTag('v9'), {
      apiBaseUrl: server.url,
      env: gh.env(),
    })
    const tampered = {
      ...release,
      assets: release.assets.map(asset => ({ ...asset, size: asset.size + 1 })),
    }
    const error = await rejection(downloadAssets(tampered, ['data.sql'], await dirs.create('gh-size'), {
      env: gh.env(),
    }))
    expect(error).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      details: { offline: true },
    })
    expect(error.message).toContain('incomplete')
  })

  it('gives up on a gh api call that never answers and reports it as offline', async () => {
    server.statuses.set(`/repos/${PRIVATE}`, 404)
    const error = await rejection(getRelease(PRIVATE, LATEST_RELEASE, {
      apiBaseUrl: server.url,
      env: gh.env('hang'),
      idleTimeoutMs: 300,
    }))
    expect(error).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      details: { offline: true },
    })
    expect(error.message).toContain('no data from the GitHub CLI')
  })

  it('gives up on a gh download that stops growing and reports it as offline', async () => {
    server.statuses.set(`/repos/${PRIVATE}`, 404)
    const release = await getRelease(PRIVATE, exactTag('v9'), {
      apiBaseUrl: server.url,
      env: gh.env(),
    })
    const error = await rejection(downloadAssets(release, ['data.sql'], await dirs.create('gh-stall'), {
      env: gh.env('hang'),
      idleTimeoutMs: 300,
    }))
    expect(error).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      details: { offline: true },
    })
    expect(error.message).toContain('no data from the GitHub CLI')
  })

  it('reports a gh HTTP 5xx answer as offline', async () => {
    server.statuses.set(`/repos/${PRIVATE}`, 404)
    const error = await rejection(getRelease(PRIVATE, LATEST_RELEASE, {
      apiBaseUrl: server.url,
      env: gh.env('unavailable'),
    }))
    expect(error).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      details: { offline: true },
    })
  })

  it('reports gh network errors as offline', async () => {
    server.statuses.set(`/repos/${PRIVATE}`, 404)
    const error = await rejection(getRelease(PRIVATE, LATEST_RELEASE, {
      apiBaseUrl: server.url,
      env: gh.env('offline'),
    }))
    expect(error).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      details: { offline: true },
    })
  })
})

describe('real GitHub', {
  tags: ['network'],
}, () => {
  it('fetches a public release and downloads a small asset', async () => {
    const release = await getRelease('cli/cli', exactTag('v2.40.0'))
    expect(release.tag).toBe('v2.40.0')
    const name = 'gh_2.40.0_checksums.txt'
    const dir = await dirs.create('network')
    await downloadAssets(release, [name], dir)
    expect(await readFile(join(dir, name), 'utf8')).toContain('linux_amd64')
  })
})
