import type { SeedCacheHit } from '../cache.ts'
import type { LatestCheck, LatestCheckContext, ResolveContext, SeedDefinition } from '../define.ts'
import type { GithubOptions, GithubRelease } from '../github.ts'
import type { LocatedSeed, ManifestSeedOptions } from './manifestSeed.ts'
import { join } from 'pathe'
import { SidegresError } from '../../errors.ts'
import { SeedCache, validateSeedVersion } from '../cache.ts'
import { downloadAssets, exactTag, getRelease, LATEST_RELEASE } from '../github.ts'
import { assertManifestSize, MANIFEST_FILE, parseManifestFile, readManifest, referencedFiles, verifyAssets } from '../manifest.ts'
import { manifestSeed } from './manifestSeed.ts'

const REPO = /^[\w.-]+\/[\w.-]+$/

export interface GithubReleaseOptions extends ManifestSeedOptions {
  /** Release tag or `latest` (default). */
  version?: 'latest' | (string & {})
}

/** Test hooks; not part of the documented API. */
export interface GithubReleaseInternalOptions {
  apiBaseUrl?: string
  /** Cache root; default `seedCacheDir()`. */
  cacheDir?: string
  /** Environment for `gh` and the cache limits; default `process.env`. */
  env?: NodeJS.ProcessEnv
  /** Anonymous GitHub requests fail as offline after this long without data. */
  idleTimeoutMs?: number
}

function configError(message: string, key: string) {
  return new SidegresError('CONFIG_INVALID', `Invalid seed definition:\n  githubRelease: ${message}`, {
    details: {
      issues: [
        { key, message },
      ],
    },
  })
}

/** Errors after which the newest cached release may be used. */
function isUnreachable(error: unknown) {
  if (!(error instanceof SidegresError) || error.code !== 'SEED_SOURCE_UNAVAILABLE')
    return false
  const details = error.details
  return typeof details === 'object' && details !== null
    && (('offline' in details && details.offline === true) || ('reason' in details && (details.reason === 'gh-missing' || details.reason === 'gh-auth')))
}

function isGhAuth(error: unknown) {
  return error instanceof SidegresError && typeof error.details === 'object' && error.details !== null
    && 'reason' in error.details && error.details.reason === 'gh-auth'
}

/** The declared asset sizes must fit the cache size cap (`0` = no cap) before anything large is downloaded. */
function assertWithinBudget(release: GithubRelease, names: string[], limitBytes: number) {
  const unique = new Set(names)
  const bytes = release.assets.filter(asset => unique.has(asset.name)).reduce((sum, asset) => sum + asset.size, 0)
  if (limitBytes === 0 || bytes <= limitBytes)
    return
  throw new SidegresError('SEED_FAILED', `Release ${release.tag} of ${release.repo} needs ${bytes} bytes, more than the seed cache limit of ${limitBytes} bytes (SIDEGRES_SEED_CACHE_MAX)`, {
    details: {
      phase: 'download',
      repo: release.repo,
      tag: release.tag,
      bytes,
      limitBytes,
    },
  })
}

/** `SEED_FAILED` when a cached release does not fit the cache limit, else `null`; a hit cannot outgrow a lowered `SIDEGRES_SEED_CACHE_MAX`. */
function overLimit(seedCache: SeedCache, repo: string, version: string, hit: SeedCacheHit): SidegresError | null {
  const limitBytes = seedCache.limits.maxBytes
  if (limitBytes === 0 || hit.entry.bytes <= limitBytes)
    return null
  return new SidegresError('SEED_FAILED', `Cached release ${version} of ${repo} has ${hit.entry.bytes} bytes, more than the seed cache limit of ${limitBytes} bytes; raise SIDEGRES_SEED_CACHE_MAX or run sidegres seed prune`, {
    details: {
      phase: 'download',
      repo,
      tag: version,
      bytes: hit.entry.bytes,
      limitBytes,
    },
  })
}

async function lookupWithinBudget(seedCache: SeedCache, sourceId: string, repo: string, version: string): Promise<SeedCacheHit | null> {
  const hit = await seedCache.lookup(sourceId, version)
  const error = hit === null
    ? null
    : overLimit(seedCache, repo, version, hit)
  if (error !== null)
    throw error
  return hit
}

/** Seeds from GitHub release assets (`manifest.json` + the files it references) through the shared cache. */
export function githubRelease(repo: `${string}/${string}`, options: GithubReleaseOptions = {}): SeedDefinition {
  // Only documented keys: internal hooks never come from a config.
  return createGithubRelease(repo, {
    ...(options.version === undefined
      ? {}
      : { version: options.version }),
    ...(options.params === undefined
      ? {}
      : { params: options.params }),
    ...(options.auto === undefined
      ? {}
      : { auto: options.auto }),
    ...(options.after === undefined
      ? {}
      : { after: options.after }),
    ...(options.verifyOnSeed === undefined
      ? {}
      : { verifyOnSeed: options.verifyOnSeed }),
    ...(options.afterTimeoutMs === undefined
      ? {}
      : { afterTimeoutMs: options.afterTimeoutMs }),
    ...(options.hookTimeoutMs === undefined
      ? {}
      : { hookTimeoutMs: options.hookTimeoutMs }),
  })
}

/** `githubRelease` with test hooks. */
export function createGithubRelease(repo: `${string}/${string}`, options: GithubReleaseOptions = {}, internal: GithubReleaseInternalOptions = {}): SeedDefinition {
  if (typeof repo !== 'string' || !REPO.test(repo) || repo.split('/').some(part => part === '.' || part === '..' || part.startsWith('-')))
    throw configError(`repo must be "owner/name", got ${JSON.stringify(repo)}`, 'repo')
  const configured = options.version ?? 'latest'
  if (configured !== 'latest') {
    try {
      validateSeedVersion(configured)
    }
    catch {
      throw configError(`version must be "latest" or a release tag, got ${JSON.stringify(configured)}`, 'version')
    }
  }
  const pinned = configured === 'latest'
    ? undefined
    : configured
  const { apiBaseUrl, cacheDir, env, idleTimeoutMs } = internal
  const { version: _version, ...seedOptions } = options
  const sourceId = `gh:${repo}`

  function cache(now?: () => number) {
    return new SeedCache({
      ...(cacheDir === undefined
        ? {}
        : { root: cacheDir }),
      ...(env === undefined
        ? {}
        : { env }),
      ...(now === undefined
        ? {}
        : { now }),
    })
  }

  function githubOptions(ctx: Pick<ResolveContext, 'signal'>): GithubOptions {
    return {
      signal: ctx.signal,
      ...(idleTimeoutMs === undefined
        ? {}
        : { idleTimeoutMs }),
      ...(apiBaseUrl === undefined
        ? {}
        : { apiBaseUrl }),
      ...(env === undefined
        ? {}
        : { env }),
    }
  }

  /** The returned entry can be another process' copy or an adopted directory, so it is checked against the cap too. */
  async function download(seedCache: SeedCache, release: GithubRelease, ctx: ResolveContext) {
    const published = await seedCache.publish(sourceId, release.tag, async (dir) => {
      ctx.progress('download')
      const manifestAsset = release.assets.find(asset => asset.name === MANIFEST_FILE)
      if (manifestAsset !== undefined)
        assertManifestSize(manifestAsset.size, `${MANIFEST_FILE} of ${release.repo} ${release.tag}`)
      await downloadAssets(release, [MANIFEST_FILE], dir, githubOptions(ctx))
      const { section } = await parseManifestFile(join(dir, MANIFEST_FILE))
      const files = referencedFiles(section)
      assertWithinBudget(release, [MANIFEST_FILE, ...files], seedCache.limits.maxBytes)
      await downloadAssets(release, files, dir, {
        ...githubOptions(ctx),
        onProgress: (done, total, asset) => ctx.progress('download', done, total, asset),
      })
      // `manifestSeed.resolve` reports the checksum phase.
      const { manifest } = await readManifest(dir, { requireAssets: true })
      await verifyAssets(dir, manifest, files, ctx.signal)
    })
    const error = overLimit(seedCache, repo, release.tag, published)
    if (error !== null)
      throw error
    return published
  }

  /** The tag `latest` last resolved to if cached, else the newest cached release. */
  async function fromCache(seedCache: SeedCache, error: unknown, ctx: ResolveContext): Promise<LocatedSeed> {
    const latest = await seedCache.readLatest(sourceId)
    const newestFirst = (await seedCache.entries(sourceId))
      .filter(entry => entry.kind === 'release')
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .map(entry => entry.version)
    const candidates = [
      ...new Set([
        ...(latest === null
          ? []
          : [latest.tag]),
        ...newestFirst,
      ]),
    ]
    let oversized: SidegresError | null = null
    for (const version of candidates) {
      const hit = await seedCache.lookup(sourceId, version)
      // A release over a lowered cache limit is skipped; an older one may still fit.
      const tooLarge = hit === null
        ? null
        : overLimit(seedCache, repo, version, hit)
      oversized ??= tooLarge
      if (hit !== null && tooLarge === null) {
        if (!ctx.offline) {
          ctx.logger.warn(isGhAuth(error)
            ? `seed source unreachable, using cached ${version} (GitHub CLI not logged in; run \`gh auth login\` for newer releases)`
            : `seed source unreachable, using cached ${version}`)
        }
        return {
          dir: hit.dir,
          version,
          requireAssets: true,
          fromCache: true,
        }
      }
    }
    if (oversized !== null)
      throw oversized
    if (error instanceof SidegresError)
      throw error
    throw unavailableOffline(null)
  }

  function unavailableOffline(tag: string | null) {
    return new SidegresError('SEED_SOURCE_UNAVAILABLE', `${repo}: ${tag === null
      ? 'no release'
      : `release ${tag}`} is not cached and the source is offline`, {
      details: { repo, tag: tag ?? 'latest', offline: true },
    })
  }

  async function locate(ctx: ResolveContext): Promise<LocatedSeed> {
    const seedCache = cache()
    await seedCache.ensureRoot()
    // `--tag` and a confirmed version name one exact release, even one tagged `latest`.
    const requested = ctx.version ?? pinned
    if (requested !== undefined) {
      const tag = validateSeedVersion(requested)
      const hit = await lookupWithinBudget(seedCache, sourceId, repo, tag)
      if (hit !== null)
        return { dir: hit.dir, version: tag, requireAssets: true }
      if (ctx.offline)
        throw unavailableOffline(tag)
      const release = await getRelease(repo, exactTag(tag), githubOptions(ctx))
      if (release.tag !== tag) {
        throw new SidegresError('SEED_SOURCE_UNAVAILABLE', `${repo}: GitHub returned release ${release.tag} for tag ${tag}`, {
          details: {
            repo,
            tag,
            resolved: release.tag,
            offline: false,
          },
        })
      }
      const published = await download(seedCache, release, ctx)
      return {
        dir: published.dir,
        version: tag,
        requireAssets: true,
        verified: published.filled,
      }
    }
    if (ctx.offline)
      return fromCache(seedCache, null, ctx)
    try {
      const requestedAt = seedCache.requestTime()
      const release = await getRelease(repo, LATEST_RELEASE, githubOptions(ctx))
      await seedCache.writeLatest(sourceId, release.tag, requestedAt)
      const hit = await lookupWithinBudget(seedCache, sourceId, repo, release.tag)
      const { dir, verified } = hit === null
        ? await download(seedCache, release, ctx).then(published => ({ dir: published.dir, verified: published.filled }))
        : { dir: hit.dir, verified: false }
      return {
        dir,
        version: release.tag,
        requireAssets: true,
        verified,
        newerVersion: null,
      }
    }
    catch (error) {
      if (!isUnreachable(error))
        throw error
      return fromCache(seedCache, error, ctx)
    }
  }

  const base = manifestSeed({
    label: repo,
    sourceId,
    options: seedOptions,
    versioned: true,
    locate,
  })

  async function resolve(ctx: ResolveContext) {
    const resolved = await base.resolve(ctx)
    try {
      await cache().evict({
        keep: { sourceId, version: resolved.version },
      })
    }
    catch (error) {
      ctx.logger.warn(`Seed cache eviction failed: ${error instanceof Error
        ? error.message
        : String(error)}`)
    }
    return resolved
  }

  /** One metadata request when the last attempt (successful or not) is missing or older than `maxAgeMs`; the attempt is claimed first. */
  async function checkLatest(ctx: LatestCheckContext): Promise<LatestCheck | null> {
    const seedCache = cache(ctx.now)
    const stored = await seedCache.readLatest(sourceId)
    if (ctx.cachedOnly) {
      return stored === null
        ? null
        : { ...stored, fresh: false }
    }
    if (!await seedCache.claimLatestAttempt(sourceId, ctx.maxAgeMs)) {
      return stored === null
        ? null
        : { ...stored, fresh: false }
    }
    const requestedAt = seedCache.requestTime()
    const release = await getRelease(repo, LATEST_RELEASE, githubOptions(ctx))
    return {
      ...await seedCache.writeLatest(sourceId, release.tag, requestedAt),
      fresh: true,
    }
  }

  return Object.freeze({
    ...base,
    resolve,
    checkLatest,
    ...(cacheDir === undefined
      ? {}
      : { cacheDir }),
    ...(pinned === undefined
      ? {}
      : { pinnedVersion: pinned }),
  })
}
