import type { Server } from 'node:http'
import type { FakeReleases } from './fixtures.ts'
import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'
import { findRelease, releaseJson } from './fixtures.ts'

export interface FakeGithubRequest {
  path: string
  userAgent: string | undefined
  authorization: string | undefined
}

export interface FakeGithubServer {
  url: string
  requests: FakeGithubRequest[]
  /** Forced status per path prefix, e.g. `{ '/repos/acme/private': 404 }`. */
  statuses: Map<string, number>
  /** Asset paths that send fewer bytes than announced. */
  truncated: Set<string>
  /** Paths that never answer (no headers). */
  silent: Set<string>
  /** Asset paths that send headers and half the body, then nothing. */
  stalled: Set<string>
  close: () => Promise<void>
}

/** Emulates `/repos/{o}/{r}/releases/latest`, `/releases/tags/{tag}` and asset downloads under `/download/`. */
export async function startFakeGithub(releases: FakeReleases): Promise<FakeGithubServer> {
  const requests: FakeGithubRequest[] = []
  const statuses = new Map<string, number>()
  const truncated = new Set<string>()
  const silent = new Set<string>()
  const stalled = new Set<string>()
  let base = ''
  const server: Server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname)
    requests.push({ path, userAgent: req.headers['user-agent'], authorization: req.headers.authorization })
    if (silent.has(path))
      return
    const forced = [...statuses].find(([prefix]) => path.startsWith(prefix))
    if (forced !== undefined) {
      res.writeHead(forced[1], { 'content-type': 'application/json' }).end('{"message":"forced"}')
      return
    }
    const api = /^\/repos\/([^/]+\/[^/]+)\/releases\/(?:latest|tags\/(.+))$/.exec(path)
    if (api?.[1] !== undefined) {
      const repo = api[1]
      const release = findRelease(releases, repo, api[2] === undefined
        ? null
        : decodeURIComponent(api[2]))
      if (release === null) {
        res.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"Not Found"}')
        return
      }
      const json = releaseJson(repo, release.tag, release.assets, name => `${base}/download/${repo}/${release.tag}/${name}`)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(json))
      return
    }
    const download = /^\/download\/([^/]+\/[^/]+)\/([^/]+)\/([^/]+)$/.exec(path)
    const repo = download?.[1]
    const tag = download?.[2]
    const name = download?.[3]
    const content = repo === undefined || tag === undefined || name === undefined
      ? undefined
      : findRelease(releases, repo, tag)?.assets[name]
    if (content === undefined) {
      res.writeHead(404).end()
      return
    }
    const body = Buffer.from(content)
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(body.length),
    })
    if (stalled.has(path)) {
      res.write(body.subarray(0, Math.floor(body.length / 2)))
      return
    }
    if (truncated.has(path)) {
      res.write(body.subarray(0, Math.floor(body.length / 2)))
      res.destroy()
      return
    }
    res.end(body)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string')
    throw new Error('no address')
  base = `http://127.0.0.1:${address.port}`
  return {
    url: base,
    requests,
    statuses,
    truncated,
    silent,
    stalled,
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections()
      server.close(error => error === undefined
        ? resolve()
        : reject(error))
    }),
  }
}
