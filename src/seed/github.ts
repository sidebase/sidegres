import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import process from 'node:process'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { join } from 'pathe'
import { z } from 'zod'
import { SidegresError } from '../errors.ts'
import { TOOL_VERSION } from '../version.ts'
import { isValidSeedVersion, validateSeedVersion } from './cache.ts'

export const GITHUB_API_BASE_URL = 'https://api.github.com'
/** `gh` must use github.com, not a configured Enterprise host: the cache identity has no host. */
const GH_HOST = 'github.com'
const REPO = /^[\w.-]+\/[\w.-]+$/
const ASSET_NAME = /^[\w.-]+$/
const FALLBACK_STATUSES = new Set([401, 403, 404, 429])
const GH_AUTH_REQUIRED_EXIT = 4
const GH_MAX_BUFFER = 32 * 1024 * 1024
const GH_OFFLINE = /error connecting to|could not resolve host|dial tcp|i\/o timeout|connection refused|network is unreachable|TLS handshake timeout/i
const GH_NOT_FOUND = /HTTP 404|not found/i
const GH_SERVER_ERROR = /HTTP 5\d\d\b/

const execFileAsync = promisify(execFile)

export interface GithubAsset {
  name: string
  size: number
  /** `browser_download_url` (API) or the asset API URL (gh). */
  url: string
}

export interface GithubRelease {
  repo: string
  tag: string
  assets: GithubAsset[]
  /** How the metadata was fetched; private releases download through `gh` as well. */
  via: 'api' | 'gh'
}

export interface GithubOptions {
  apiBaseUrl?: string
  signal?: AbortSignal
  /** Requests and `gh` calls fail as offline after this long without data. Default 30 s. */
  idleTimeoutMs?: number
  /** Environment for `gh` (default `process.env`). */
  env?: NodeJS.ProcessEnv
}

/** Cumulative bytes over all requested assets. */
export type DownloadProgress = (doneBytes: number, totalBytes: number, asset: string) => void

export interface DownloadOptions extends GithubOptions {
  onProgress?: DownloadProgress
}

const releaseSchema = z.object({
  tag_name: z.string().min(1),
  assets: z.array(z.object({
    name: z.string(),
    size: z.number().int().nonnegative(),
    url: z.string(),
    browser_download_url: z.string(),
  })),
})

const execErrorSchema = z.object({
  code: z.union([
    z.string(),
    z.number(),
  ]).nullish(),
  stderr: z.union([
    z.string(),
    z.instanceof(Buffer),
  ]).nullish(),
})

type Reason = 'offline' | 'not-found' | 'gh-missing' | 'gh-auth' | 'gh-failed' | 'http'

function unavailable(message: string, repo: string, selector: ReleaseSelector, reason: Reason, extra: { status?: number, cause?: unknown } = {}) {
  return new SidegresError('SEED_SOURCE_UNAVAILABLE', message, {
    details: {
      repo,
      tag: selectorDetail(selector),
      reason,
      offline: reason === 'offline',
      ...(extra.status === undefined
        ? {}
        : { status: extra.status }),
    },
    cause: extra.cause,
  })
}

/** The moving latest release, or one exact tag (also a tag literally named `latest`). */
export type ReleaseSelector = { kind: 'latest' } | { kind: 'tag', tag: string }

export const LATEST_RELEASE: ReleaseSelector = Object.freeze({ kind: 'latest' })

export function exactTag(tag: string): ReleaseSelector {
  return { kind: 'tag', tag }
}

function selectorDetail(selector: ReleaseSelector) {
  return selector.kind === 'latest'
    ? 'latest'
    : selector.tag
}

function describeRelease(selector: ReleaseSelector) {
  return selector.kind === 'latest'
    ? 'the latest release'
    : `release ${selector.tag}`
}

function splitRepo(repo: string) {
  if (!REPO.test(repo) || repo.split('/').some(part => part === '.' || part === '..' || part.startsWith('-'))) {
    throw new SidegresError('USAGE', `Invalid GitHub repository "${repo}": expected owner/name`, {
      details: { repo },
    })
  }
  return repo
}

function isAbort(error: unknown, signal?: AbortSignal) {
  return signal?.aborted === true || (error instanceof Error && error.name === 'AbortError')
}

function releasePath(repo: string, selector: ReleaseSelector) {
  return selector.kind === 'latest'
    ? `repos/${repo}/releases/latest`
    : `repos/${repo}/releases/tags/${encodeURIComponent(selector.tag)}`
}

function headers(accept: string) {
  return {
    'Accept': accept,
    'User-Agent': `sidegres/${TOOL_VERSION}`,
  }
}

export const GITHUB_IDLE_TIMEOUT_MS = 30_000

/** Aborts when no data arrived for `ms` (connect, headers, body chunks); follows the caller's signal. */
class IdleTimer {
  private readonly controller = new AbortController()
  private timer: NodeJS.Timeout | undefined
  private readonly ms: number
  private readonly parent: AbortSignal | undefined
  private readonly onParentAbort = () => this.controller.abort(this.parent?.reason)
  timedOut = false

  constructor(ms: number, parent: AbortSignal | undefined) {
    this.ms = ms
    this.parent = parent
    if (parent?.aborted === true)
      this.controller.abort(parent.reason)
    else
      parent?.addEventListener('abort', this.onParentAbort, { once: true })
    this.touch()
  }

  get signal() {
    return this.controller.signal
  }

  touch() {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timedOut = true
      this.controller.abort()
    }, this.ms)
    this.timer.unref()
  }

  stop() {
    clearTimeout(this.timer)
    this.parent?.removeEventListener('abort', this.onParentAbort)
  }
}

function idleTimer(options: GithubOptions) {
  return new IdleTimer(options.idleTimeoutMs ?? GITHUB_IDLE_TIMEOUT_MS, options.signal)
}

const fsError = z.looseObject({
  syscall: z.string(),
  code: z.string(),
})

function networkFailure(error: unknown, idle: IdleTimer, options: GithubOptions, message: string, repo: string, selector: ReleaseSelector) {
  if (idle.timedOut)
    return unavailable(`${message}: no data from GitHub for ${Math.round((options.idleTimeoutMs ?? GITHUB_IDLE_TIMEOUT_MS) / 1000)} s`, repo, selector, 'offline', { cause: error })
  if (isAbort(error, options.signal))
    return error
  return unavailable(`${message}: ${error instanceof Error
    ? error.message
    : String(error)}`, repo, selector, 'offline', { cause: error })
}

async function request(url: string, accept: string, repo: string, selector: ReleaseSelector, options: GithubOptions, idle: IdleTimer) {
  try {
    return await fetch(url, {
      headers: headers(accept),
      signal: idle.signal,
      redirect: 'follow',
    })
  }
  catch (error) {
    throw networkFailure(error, idle, options, `GitHub is unreachable (${repo}, ${describeRelease(selector)})`, repo, selector)
  }
}

function toRelease(repo: string, raw: unknown, via: GithubRelease['via'], selector: ReleaseSelector): GithubRelease {
  const parsed = releaseSchema.safeParse(raw)
  if (!parsed.success)
    throw unavailable(`Unexpected release data from GitHub for ${repo} (${describeRelease(selector)})`, repo, selector, 'http', { cause: parsed.error })
  if (!isValidSeedVersion(parsed.data.tag_name))
    throw unavailable(`GitHub returned an unsupported tag name ${JSON.stringify(parsed.data.tag_name)} for ${repo} (${describeRelease(selector)})`, repo, selector, 'http')
  return {
    repo,
    tag: parsed.data.tag_name,
    via,
    assets: parsed.data.assets.map(asset => ({
      name: asset.name,
      size: asset.size,
      url: via === 'api'
        ? asset.browser_download_url
        : asset.url,
    })),
  }
}

interface GhFailure {
  code: string | number | null
  stderr: string
}

function ghFailure(error: unknown): GhFailure {
  const parsed = execErrorSchema.safeParse(error)
  const stderr = parsed.success
    ? parsed.data.stderr
    : undefined
  return {
    code: parsed.success
      ? parsed.data.code ?? null
      : null,
    stderr: stderr === undefined || stderr === null
      ? ''
      : stderr.toString(),
  }
}

interface GhCall {
  args: string[]
  repo: string
  selector: ReleaseSelector
  /** Why gh is used (for error messages). */
  why: string
  /** A download: growth of `dir` counts as data; more than `maxBytes` new bytes stops gh with `tooLarge()`. */
  download?: { dir: string, maxBytes: number, tooLarge: () => SidegresError }
}

async function directoryBytes(dir: string) {
  let total = 0
  for (const name of await readdir(dir))
    total += (await stat(join(dir, name)).catch(() => null))?.size ?? 0
  return total
}

/** Watches a gh download: growth keeps the idle timer alive, passing the declared size aborts. */
function watchDownload(watch: NonNullable<GhCall['download']>, idle: IdleTimer, oversize: AbortController, idleMs: number) {
  const baseline = directoryBytes(watch.dir).catch(() => 0)
  let last = 0
  let busy = false
  const timer = setInterval(() => {
    if (busy)
      return
    busy = true
    void Promise.all([
      baseline,
      directoryBytes(watch.dir),
    ]).then(([before, bytes]) => {
      if (bytes > last)
        idle.touch()
      last = bytes
      if (bytes - before > watch.maxBytes)
        oversize.abort()
    }, () => {}).finally(() => {
      busy = false
    })
  }, Math.max(20, Math.min(1000, Math.floor(idleMs / 4))))
  timer.unref()
  return timer
}

/** Runs gh; no data for `idleTimeoutMs` (a metadata call, or a download that stops growing) kills it as offline. */
async function runGh(call: GhCall, options: GithubOptions) {
  const idleMs = options.idleTimeoutMs ?? GITHUB_IDLE_TIMEOUT_MS
  const idle = idleTimer(options)
  const oversize = new AbortController()
  const watcher = call.download === undefined
    ? undefined
    : watchDownload(call.download, idle, oversize, idleMs)
  try {
    const { stdout } = await execFileAsync('gh', call.args, {
      env: options.env ?? process.env,
      signal: AbortSignal.any([idle.signal, oversize.signal]),
      maxBuffer: GH_MAX_BUFFER,
      windowsHide: true,
    })
    return stdout
  }
  catch (error) {
    if (idle.timedOut)
      throw unavailable(`GitHub is unreachable (${call.repo}, ${describeRelease(call.selector)}): no data from the GitHub CLI for ${Math.round(idleMs / 1000)} s`, call.repo, call.selector, 'offline', { cause: error })
    if (oversize.signal.aborted && call.download !== undefined)
      throw call.download.tooLarge()
    if (isAbort(error, options.signal))
      throw error
    throw ghError(error, call.repo, call.selector, call.why)
  }
  finally {
    idle.stop()
    clearInterval(watcher)
  }
}

function ghError(error: unknown, repo: string, selector: ReleaseSelector, why: string) {
  const failure = ghFailure(error)
  const detail = failure.stderr.trim()
  if (failure.code === 'ENOENT') {
    return unavailable(`${repo}: ${describeRelease(selector)} is not publicly reachable (${why}); install the GitHub CLI or make the repository public`, repo, selector, 'gh-missing', { cause: error })
  }
  if (failure.code === GH_AUTH_REQUIRED_EXIT || /gh auth login/.test(detail)) {
    return unavailable(`${repo}: ${describeRelease(selector)} needs GitHub access (${why}) and the GitHub CLI is not logged in. Run \`gh auth login\` and retry.`, repo, selector, 'gh-auth', { cause: error })
  }
  if (GH_OFFLINE.test(detail) || GH_SERVER_ERROR.test(detail))
    return unavailable(`GitHub is unreachable (${repo}, ${describeRelease(selector)}): ${detail}`, repo, selector, 'offline', { cause: error })
  if (GH_NOT_FOUND.test(detail)) {
    const message = selector.kind === 'latest'
      ? `No release found in ${repo}`
      : `Release ${selector.tag} not found in ${repo}`
    return unavailable(`${message} (checked anonymously and with gh)`, repo, selector, 'not-found', { cause: error })
  }
  return unavailable(`gh failed for ${repo} (${describeRelease(selector)}): ${detail || String(error)}`, repo, selector, 'gh-failed', { cause: error })
}

function fallbackReason(status: number) {
  return status === 404
    ? 'not found anonymously'
    : status === 429 || status === 403
      ? `HTTP ${status}, private or rate limited`
      : `HTTP ${status}`
}

function httpFailure(status: number, repo: string, selector: ReleaseSelector, what: string) {
  return status >= 500
    ? unavailable(`GitHub returned HTTP ${status} for ${what} (${repo})`, repo, selector, 'offline', { status })
    : unavailable(`GitHub returned HTTP ${status} for ${what} (${repo})`, repo, selector, 'http', { status })
}

/** Reads the body chunk by chunk so a slow but live response keeps the idle timer alive. */
async function readJson(response: Response, idle: IdleTimer): Promise<unknown> {
  const chunks: Buffer[] = []
  if (response.body !== null) {
    for await (const chunk of response.body) {
      idle.touch()
      chunks.push(Buffer.from(chunk))
    }
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** Release metadata: anonymous API first, `gh api` on 401/403/404/429. No token is read. */
export async function getRelease(repo: string, selector: ReleaseSelector, options: GithubOptions = {}): Promise<GithubRelease> {
  splitRepo(repo)
  if (selector.kind === 'tag')
    validateSeedVersion(selector.tag)
  const path = releasePath(repo, selector)
  const base = (options.apiBaseUrl ?? GITHUB_API_BASE_URL).replace(/\/+$/, '')
  const idle = idleTimer(options)
  let response: Response
  try {
    response = await request(`${base}/${path}`, 'application/vnd.github+json', repo, selector, options, idle)
    if (response.ok) {
      let json: unknown
      try {
        json = await readJson(response, idle)
      }
      catch (error) {
        throw networkFailure(error, idle, options, `GitHub is unreachable (${repo}, ${describeRelease(selector)})`, repo, selector)
      }
      return toRelease(repo, json, 'api', selector)
    }
    await response.body?.cancel()
  }
  finally {
    idle.stop()
  }
  if (!FALLBACK_STATUSES.has(response.status))
    throw httpFailure(response.status, repo, selector, describeRelease(selector))
  const stdout = await runGh({
    args: [
      'api',
      '--hostname',
      GH_HOST,
      '-H',
      'Accept: application/vnd.github+json',
      '--',
      path,
    ],
    repo,
    selector,
    why: fallbackReason(response.status),
  }, options)
  let json: unknown
  try {
    json = JSON.parse(stdout)
  }
  catch (error) {
    throw unavailable(`gh returned invalid JSON for ${repo} (${describeRelease(selector)})`, repo, selector, 'gh-failed', { cause: error })
  }
  return toRelease(repo, json, 'gh', selector)
}

function progressCounter(onProgress: DownloadProgress | undefined, totalBytes: number) {
  let done = 0
  return {
    add(bytes: number, asset: string) {
      done += bytes
      onProgress?.(done, totalBytes, asset)
    },
    get done() {
      return done
    },
  }
}

async function downloadWithGh(release: GithubRelease, asset: GithubAsset, dir: string, options: GithubOptions) {
  await runGh({
    args: [
      'release',
      'download',
      '-R',
      `${GH_HOST}/${release.repo}`,
      '-p',
      asset.name,
      '-D',
      dir,
      '--clobber',
      '--',
      release.tag,
    ],
    repo: release.repo,
    selector: exactTag(release.tag),
    why: `asset ${asset.name}`,
    download: {
      dir,
      maxBytes: asset.size,
      tooLarge: () => oversized(release, asset),
    },
  }, options)
}

function oversized(release: GithubRelease, asset: GithubAsset) {
  return unavailable(`Download of ${asset.name} from ${release.repo} (${release.tag}) sent more than the ${asset.size} bytes the release declares`, release.repo, exactTag(release.tag), 'http')
}

/**
 * Streams `names` into `dir` (anonymous for API releases, else or on 401/403/404/429 through `gh release download`).
 * `dir` must be disposable (a cache publish partial): a failed download leaves partial files behind.
 */
export async function downloadAssets(release: GithubRelease, names: string[], dir: string, options: DownloadOptions = {}) {
  const assets = names.map((name) => {
    const asset = release.assets.find(candidate => candidate.name === name)
    if (asset === undefined || !ASSET_NAME.test(name) || name === '.' || name === '..' || name.startsWith('-')) {
      throw new SidegresError('SEED_MANIFEST_INVALID', `Release ${release.tag} of ${release.repo} has no asset "${name}"`, {
        details: { repo: release.repo, tag: release.tag, asset: name },
      })
    }
    return asset
  })
  const progress = progressCounter(options.onProgress, assets.reduce((sum, asset) => sum + asset.size, 0))
  for (const asset of assets) {
    const file = join(dir, asset.name)
    if (release.via === 'api' && await downloadAnonymous(release, asset, file, progress, options))
      continue
    await downloadWithGh(release, asset, dir, options)
    const size = await stat(file).then(stats => stats.size, () => 0)
    if (size !== asset.size)
      throw incomplete(release, asset, size)
    progress.add(size, asset.name)
  }
}

function incomplete(release: GithubRelease, asset: GithubAsset, bytes: number) {
  return unavailable(`Download of ${asset.name} from ${release.repo} (${release.tag}) is incomplete: ${bytes} of ${asset.size} bytes`, release.repo, exactTag(release.tag), 'offline')
}

/** `false` when GitHub refuses anonymous access (fall back to gh). */
async function downloadAnonymous(release: GithubRelease, asset: GithubAsset, file: string, progress: ReturnType<typeof progressCounter>, options: GithubOptions) {
  const idle = idleTimer(options)
  let written = 0
  try {
    const response = await request(asset.url, 'application/octet-stream', release.repo, exactTag(release.tag), options, idle)
    if (FALLBACK_STATUSES.has(response.status)) {
      await response.body?.cancel()
      return false
    }
    if (!response.ok || response.body === null) {
      await response.body?.cancel()
      throw httpFailure(response.status, release.repo, exactTag(release.tag), `asset ${asset.name}`)
    }
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        idle.touch()
        if (written + chunk.length > asset.size) {
          callback(oversized(release, asset))
          return
        }
        written += chunk.length
        progress.add(chunk.length, asset.name)
        callback(null, chunk)
      },
    })
    const output = createWriteStream(file, { mode: 0o600 })
    let writeError: unknown = null
    output.once('error', (error) => {
      // Only a file system error of the stream itself; a torn-down pipeline also ends it with an error.
      if (fsError.safeParse(error).success)
        writeError = error
    })
    try {
      await pipeline(Readable.fromWeb(response.body), meter, output, { signal: idle.signal })
    }
    catch (error) {
      if (error instanceof SidegresError)
        throw error
      // A local disk error is not GitHub being unreachable: no offline fallback.
      if (writeError !== null) {
        throw new SidegresError('SEED_FAILED', `Could not write ${asset.name} to ${file}: ${writeError instanceof Error
          ? writeError.message
          : String(writeError)}`, {
          details: { phase: 'download', file },
          cause: writeError,
        })
      }
      throw networkFailure(error, idle, options, `Download of ${asset.name} from ${release.repo} (${release.tag}) failed`, release.repo, exactTag(release.tag))
    }
  }
  finally {
    idle.stop()
  }
  if (written !== asset.size)
    throw incomplete(release, asset, written)
  return true
}
