import type { GithubRelease } from '../../../src/seed/github.ts'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SidegresError } from '../../../src/errors.ts'
import { downloadAssets, exactTag, getRelease, LATEST_RELEASE } from '../../../src/seed/github.ts'

const SOURCE = fileURLToPath(new URL('../../../src/seed/github.ts', import.meta.url))
const REPO = 'acme/app-testdata'
const NO_GH = {
  env: { PATH: '' },
}

function release(tag: string) {
  return {
    tag_name: tag,
    assets: [
      {
        name: 'manifest.json',
        size: 2,
        url: 'https://api.invalid/a/1',
        browser_download_url: 'https://dl.invalid/manifest.json',
      },
    ],
  }
}

function stubFetch(handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>) {
  const calls: { url: string, init: RequestInit | undefined }[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request
      ? input.url
      : input.toString()
    calls.push({ url, init })
    return handler(url, init)
  }))
  return calls
}

async function rejection(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (caught: unknown) => caught)
  if (!(error instanceof SidegresError))
    throw new Error(`expected SidegresError, got ${String(error)}`)
  return error
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('getRelease', () => {
  it('requests latest or a tag from the API base', async () => {
    const calls = stubFetch(url => Response.json(release(url.endsWith('latest')
      ? 'v3'
      : 'v1.0_rc-1')))
    expect(await getRelease(REPO, LATEST_RELEASE, { apiBaseUrl: 'http://api.test/' })).toEqual({
      repo: REPO,
      tag: 'v3',
      via: 'api',
      assets: [
        { name: 'manifest.json', size: 2, url: 'https://dl.invalid/manifest.json' },
      ],
    })
    await getRelease(REPO, exactTag('v1.0_rc-1'), { apiBaseUrl: 'http://api.test' })
    expect(calls.map(call => call.url)).toEqual([
      `http://api.test/repos/${REPO}/releases/latest`,
      `http://api.test/repos/${REPO}/releases/tags/v1.0_rc-1`,
    ])
    const headers = new Headers(calls[0]?.init?.headers)
    expect(headers.get('user-agent')).toMatch(/^sidegres\/\d/)
    expect(headers.has('authorization')).toBe(false)
  })

  it('requests a tag literally named latest by its tag path', async () => {
    const calls = stubFetch(() => Response.json(release('latest')))
    expect((await getRelease(REPO, exactTag('latest'))).tag).toBe('latest')
    expect(calls[0]?.url).toBe(`https://api.github.com/repos/${REPO}/releases/tags/latest`)
  })

  it('defaults to api.github.com', async () => {
    const calls = stubFetch(() => Response.json(release('v1')))
    await getRelease(REPO, exactTag('v1'))
    expect(calls[0]?.url).toBe(`https://api.github.com/repos/${REPO}/releases/tags/v1`)
  })

  it.each([
    'acme',
    'acme/app/x',
    '../etc',
    'acme/app testdata',
    '-R/app',
    'acme/--repo',
  ])('rejects repo %j', async (repo) => {
    stubFetch(() => Response.json(release('v1')))
    expect((await rejection(getRelease(repo, LATEST_RELEASE))).code).toBe('USAGE')
  })

  it.each([500, 502, 503])('treats HTTP %i as offline without gh', async (status) => {
    stubFetch(() => new Response('', { status }))
    const error = await rejection(getRelease(REPO, LATEST_RELEASE, NO_GH))
    expect(error.details).toMatchObject({
      offline: true,
      status,
      repo: REPO,
      tag: 'latest',
    })
  })

  it('treats a failed request as offline', async () => {
    stubFetch(() => {
      throw new TypeError('fetch failed')
    })
    const error = await rejection(getRelease(REPO, exactTag('v1'), NO_GH))
    expect(error).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      details: { offline: true },
    })
  })

  it('does not fall back to gh for other client errors', async () => {
    stubFetch(() => new Response('', { status: 422 }))
    const error = await rejection(getRelease(REPO, exactTag('v1'), NO_GH))
    expect(error.details).toMatchObject({ offline: false, reason: 'http', status: 422 })
  })

  it('rejects malformed release data', async () => {
    stubFetch(() => Response.json({ tag_name: 1 }))
    expect((await rejection(getRelease(REPO, exactTag('v1')))).code).toBe('SEED_SOURCE_UNAVAILABLE')
  })

  it('passes an abort through', async () => {
    const controller = new AbortController()
    controller.abort()
    stubFetch((_url, init) => {
      init?.signal?.throwIfAborted()
      return Response.json(release('v1'))
    })
    await expect(getRelease(REPO, exactTag('v1'), { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('tags', () => {
  it.each([
    '-D..',
    '--clobber',
    '../x',
    'a/b',
    '.hidden',
  ])('rejects requested tag %j before any request', async (tag) => {
    const calls = stubFetch(() => Response.json(release('v1')))
    expect((await rejection(getRelease(REPO, exactTag(tag)))).code).toBe('USAGE')
    expect(calls).toEqual([])
  })

  it.each(['-D..', '--clobber', '../x', 'a/b'])('rejects tag_name %j from the API', async (tagName) => {
    stubFetch(() => Response.json(release(tagName)))
    const error = await rejection(getRelease(REPO, LATEST_RELEASE))
    expect(error).toMatchObject({
      code: 'SEED_SOURCE_UNAVAILABLE',
      details: { reason: 'http', offline: false },
    })
  })
})

describe('downloadAssets', () => {
  it('rejects names that are not plain release assets', async () => {
    const target: GithubRelease = {
      repo: REPO,
      tag: 'v1',
      via: 'api',
      assets: [
        { name: '../x', size: 1, url: 'https://dl.invalid/x' },
      ],
    }
    expect((await rejection(downloadAssets(target, ['../x'], '/nonexistent'))).code).toBe('SEED_MANIFEST_INVALID')
  })
})

describe('tokens', () => {
  it('never reads or sends a token', async () => {
    const source = await readFile(SOURCE, 'utf8')
    expect(source).not.toMatch(/GITHUB_TOKEN|GH_TOKEN|GH_ENTERPRISE_TOKEN/)
  })
})
