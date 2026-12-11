import type { LogLevel } from '../../config/index.ts'
import { styleText } from 'node:util'
import { S_BAR, S_BAR_END, S_BAR_START } from '@clack/prompts'
import { isAbsolute, relative } from 'pathe'
import { MEMORY_DATA_DIR } from '../../defaults.ts'
import { wrapWords } from './wrap.ts'

/** The one line that says "you are home". */
export const HOME_FOOTER = 'Enter actions · h help · q quit'

export interface BannerInfo {
  toolVersion: string
  /** `server_version` of PGlite, e.g. `18.1`. */
  pgVersion: string
  pgliteVersion: string
  port: number
  /** Addresses actually listening. */
  hosts: readonly string[]
  url: string
  shadowUrl: string | null
  /** Absolute path or `memory://`. */
  dataDir: string
  extensions: readonly string[]
  autoCreateExtension?: boolean
  synchronousCommit: boolean
  borrowAfterMs: number
  lockTimeoutMs: number
  /** Value of the `seed` row (`seedBannerValue`); absent without a configured seed. */
  seed?: string | undefined
}

export interface BannerOptions {
  /** Paths inside it are shown relative (`./.sidegres/data`). */
  cwd: string
  /** Shows the key hint. */
  interactive: boolean
  color: boolean
}

interface FrameWidth {
  /** Terminal width: long detail values wrap (paths at `/`). URLs never wrap, so they stay copyable. */
  columns?: number
}

/** Stable for scripts: the last stdout line when stdout is not a TTY, or when silent. */
export function listeningLine(port: number) {
  return `listening on port ${port}`
}

function hostPort(host: string, port: number) {
  return host.includes(':')
    ? `[${host}]:${port}`
    : `${host}:${port}`
}

function displayPath(path: string, cwd: string) {
  if (path === MEMORY_DATA_DIR) {
    return 'in memory'
  }
  const relativePath = relative(cwd, path)
  if (relativePath === '') {
    return '.'
  }
  return relativePath.startsWith('..') || isAbsolute(relativePath)
    ? path
    : `./${relativePath}`
}

/** `  label  value` rows, values wrapped (paths at `/`) below `columns`. */
export function detailTable(rows: ReadonlyArray<readonly [string, string]>, paint: (text: string) => string, columns?: number) {
  const width = Math.max(...rows.map(([label]) => label.length))
  const indent = 2 + width + 2
  return rows.flatMap(([label, value]) => {
    const [first = '', ...rest] = wrapWords(value, columns === undefined
      ? undefined
      : columns - indent)
    return [
      `  ${paint(label.padEnd(width))}  ${first}`,
      ...rest.map(line => `${' '.repeat(indent)}${line}`),
    ]
  })
}

function nonDefaultSettings(info: BannerInfo) {
  const settings: string[] = []
  if (info.autoCreateExtension) {
    settings.push('auto-create pg_trgm')
  }
  if (info.synchronousCommit) {
    settings.push('sync commit on')
  }
  if (info.borrowAfterMs > 0) {
    settings.push(`transaction borrowing after ${info.borrowAfterMs} ms`)
  }
  if (info.lockTimeoutMs > 0) {
    settings.push(`lock timeout ${info.lockTimeoutMs} ms`)
  }
  return settings
}

export function painters(color: boolean) {
  return {
    dim: (text: string) => color
      ? styleText('dim', text, { validateStream: false })
      : text,
    bold: (text: string) => color
      ? styleText('bold', text, { validateStream: false })
      : text,
    gray: (text: string) => color
      ? styleText('gray', text, { validateStream: false })
      : text,
  }
}

function sections(info: BannerInfo, cwd: string) {
  const details: Array<readonly [string, string]> = [
    [
      'data',
      displayPath(info.dataDir, cwd),
    ],
    [
      'listening',
      info.hosts.map(host => hostPort(host, info.port)).join(', '),
    ],
  ]
  if (info.extensions.length > 0) {
    details.push([
      'extensions',
      info.extensions.join(', '),
    ])
  }
  const settings = nonDefaultSettings(info)
  if (settings.length > 0) {
    details.push([
      'settings',
      settings.join(', '),
    ])
  }
  if (info.seed !== undefined) {
    details.push([
      'seed',
      info.seed,
    ])
  }

  return {
    details,
    urls: urlLines(info),
  }
}

/** Label and plain, copyable URL per connection URL: the banner rows and the `u` output. */
export function urlLines(server: { url: string, shadowUrl: string | null }): Array<[string, string]> {
  const urls: Array<[string, string]> = [
    ['DATABASE_URL', server.url],
    ['DIRECT_DATABASE_URL', server.url],
  ]
  if (server.shadowUrl !== null)
    urls.push(['SHADOW_DATABASE_URL', server.shadowUrl])
  return urls
}

function title(info: BannerInfo, bold: (text: string) => string) {
  return `${bold(`sidegres ${info.toolVersion}`)}  ·  Postgres ${info.pgVersion} (PGlite ${info.pgliteVersion})`
}

/** Rows as the start screen prints them: behind its `│`. */
export function frameRows(rows: readonly string[], color: boolean) {
  const bar = painters(color).gray(S_BAR)
  return rows.map(row => row === ''
    ? bar
    : `${bar}${row}`)
}

/** The rows between the start screen's title and its footer, without the `│`: blank rows are `''`. `status`: its section after the URLs. */
function startScreenRows(info: BannerInfo, options: Pick<BannerOptions, 'cwd' | 'color'> & FrameWidth & { status?: readonly string[] | undefined }): string[] {
  const { dim } = painters(options.color)
  const { details, urls } = sections(info, options.cwd)
  return [
    '',
    // One spare column, like every other frame.
    ...detailTable(details, dim, options.columns === undefined
      ? undefined
      : options.columns - 2),
    '',
    ...detailTable(urls, dim),
    '',
    ...(options.status === undefined || options.status.length === 0
      ? []
      : [...options.status, '']),
  ]
}

/** View V1. Plain text lines, one per value; colour only decorates labels, never carries meaning. */
export function renderBanner(info: BannerInfo, options: BannerOptions): string[] {
  const { dim, bold } = painters(options.color)
  const { details, urls } = sections(info, options.cwd)
  const lines = [
    title(info, bold),
    '',
    ...detailTable(details, dim),
    '',
    ...detailTable(urls, dim),
  ]
  // Byte-identical to the plain banner before the start screen existed.
  if (options.interactive) {
    lines.push('', info.seed === undefined
      ? '  press h for help, q to quit'
      : '  press h for help, t seed, q to quit')
  }
  return lines
}

/**
 * The start screen in the guide frame (interactive terminal): `┌  title`, `│` rows, `└  footer`, like every flow.
 * `after`: a block is above (the startup seed result): a `│` and `◇  title` continue its frame instead of `┌`.
 * `status`: the status section rows (`renderStatusRows`), a snapshot of when it is printed.
 */
export function renderStartScreen(info: BannerInfo, options: Omit<BannerOptions, 'interactive'> & FrameWidth & { after?: boolean, status?: readonly string[] | undefined }): string[] {
  const { dim, bold, gray } = painters(options.color)
  const bar = gray(S_BAR)
  // The title wraps inside the frame too; its first words stay bold.
  const name = `sidegres ${info.toolVersion}`
  const [first = '', ...rest] = wrapWords(title(info, text => text), options.columns === undefined
    ? undefined
    : options.columns - 4)
  const head = first.startsWith(name)
    ? `${bold(name)}${first.slice(name.length)}`
    : first
  return [
    ...(options.after === true
      ? [bar, `${gray('◇')}  ${head}`]
      : [`${gray(S_BAR_START)}  ${head}`]),
    ...rest.map(line => `${bar}  ${line}`),
    ...startScreenRows(info, options).map(line => `${bar}${line}`),
    `${gray(S_BAR_END)}  ${dim(HOME_FOOTER)}`,
  ]
}

/** Everything `start` prints once listening: the banner (unless `silent`), then the listening line for scripts (not on a TTY, where the banner row says it). */
export function renderStartOutput(info: BannerInfo, options: BannerOptions & { logLevel: LogLevel, isTTY: boolean }): string[] {
  if (options.logLevel === 'silent') {
    return [
      listeningLine(info.port),
    ]
  }
  const banner = renderBanner(info, options)
  return options.isTTY
    ? banner
    : [
        ...banner,
        '',
        listeningLine(info.port),
      ]
}
