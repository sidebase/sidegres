import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import process from 'node:process'
import { join } from 'pathe'
import { fakeReleasesSchema, findRelease, releaseJson } from './fixtures.ts'

/**
 * Fake `gh`. `FAKE_GH_MODE`: `ok` (default), `auth` (not logged in), `offline`, `unavailable` (HTTP 503), `hang`. `FAKE_GH_DATA`: releases JSON file.
 * `FAKE_GH_LOG`: appends each argv as a JSON line.
 */
function fail(message: string, code: number): never {
  process.stderr.write(`${message}\n`)
  process.exit(code)
}

const args = process.argv.slice(2)
const log = process.env.FAKE_GH_LOG
if (log !== undefined)
  appendFileSync(log, `${JSON.stringify(args)}\n`)

const mode = process.env.FAKE_GH_MODE ?? 'ok'
if (mode === 'auth')
  fail('To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.', 4)
if (mode === 'offline')
  fail('error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com', 1)
if (mode === 'unavailable')
  fail('gh: Service Unavailable (HTTP 503)', 1)

function hang(): void {
  setInterval(() => {}, 60_000)
}

const dataFile = process.env.FAKE_GH_DATA
const releases = fakeReleasesSchema.parse(dataFile === undefined
  ? {}
  : JSON.parse(readFileSync(dataFile, 'utf8')))

if (args[0] === 'api' && mode === 'hang') {
  hang()
}
else if (args[0] === 'api') {
  if (args[1] !== '--hostname' || args[2] !== 'github.com')
    fail('gh api: expected --hostname github.com', 1)
  const path = args.at(-1) ?? ''
  const match = /^repos\/([^/]+\/[^/]+)\/releases\/(?:latest|tags\/(.+))$/.exec(path)
  const repo = match?.[1]
  const release = repo === undefined
    ? null
    : findRelease(releases, repo, match?.[2] === undefined
        ? null
        : decodeURIComponent(match[2]))
  if (repo === undefined || release === null)
    fail('gh: Not Found (HTTP 404)', 1)
  process.stdout.write(JSON.stringify(releaseJson(repo, release.tag, release.assets, name => `https://github.invalid/${repo}/releases/download/${release.tag}/${name}`)))
  process.exit(0)
}
else if (args[0] === 'release' && args[1] === 'download') {
  const separator = args.indexOf('--')
  const tag = separator === -1
    ? ''
    : args[separator + 1] ?? ''
  const option = (flag: string) => {
    const index = args.indexOf(flag)
    return index === -1
      ? undefined
      : args[index + 1]
  }
  const qualified = option('-R') ?? ''
  if (!qualified.startsWith('github.com/'))
    fail('gh release download: expected -R github.com/<owner>/<repo>', 1)
  const repo = qualified.slice('github.com/'.length)
  const pattern = option('-p') ?? ''
  const dir = option('-D') ?? '.'
  const content = findRelease(releases, repo, tag)?.assets[pattern]
  if (content === undefined)
    fail('release not found', 1)
  if (mode === 'hang') {
    writeFileSync(join(dir, pattern), content.slice(0, Math.floor(content.length / 2)))
    hang()
  }
  else {
    writeFileSync(join(dir, pattern), content)
    process.exit(0)
  }
}
else {
  fail(`unknown command: ${args.join(' ')}`, 1)
}
