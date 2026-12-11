import { Buffer } from 'node:buffer'
import { z } from 'zod'

/** Releases by repo, then tag; `latest` names the latest tag. Asset contents are plain strings. */
export const fakeReleasesSchema = z.record(z.string(), z.object({
  latest: z.string().optional(),
  tags: z.record(z.string(), z.record(z.string(), z.string())),
}))

export type FakeReleases = z.infer<typeof fakeReleasesSchema>

export function releaseJson(repo: string, tag: string, assets: Record<string, string>, assetUrl: (name: string) => string) {
  return {
    tag_name: tag,
    assets: Object.entries(assets).map(([name, content], index) => ({
      name,
      size: Buffer.byteLength(content),
      url: `https://api.github.invalid/repos/${repo}/releases/assets/${index + 1}`,
      browser_download_url: assetUrl(name),
    })),
  }
}

/** `tag` `null`: the moving latest release. */
export function findRelease(releases: FakeReleases, repo: string, tag: string | null) {
  const entry = releases[repo]
  const resolved = tag ?? entry?.latest
  if (entry === undefined || resolved === undefined)
    return null
  const assets = entry.tags[resolved]
  return assets === undefined
    ? null
    : { tag: resolved, assets }
}
