import type { Readable, Writable } from 'node:stream'
import type { SeedSummary } from '../control/status.ts'
import type { SeedAuto, SeedConfirm, SeedConfirmInfo, SeedStartupResult, SeedStatus } from '../seed/index.ts'
import type { TransferProgress } from '../transfer/index.ts'
import type { PhaseView } from './tui/phases.ts'
import type { QuitReason } from './tui/prompts.ts'
import type { ResultBlock } from './tui/result.ts'
import type { KeyInput, PromptSuspendOptions } from './ui/keys.ts'
import type { TextSink } from './ui/logger.ts'
import { SidegresError } from '../errors.ts'
import { describeLiveData } from '../seed/consent.ts'
import { BAR, QUIT_LINE } from './tui/guide.ts'
import { createPhaseView } from './tui/phases.ts'
import { confirm } from './tui/prompts.ts'
import { neutralResultBlock, seedResultBlock } from './tui/result.ts'
import { escapeControl } from './ui/format.ts'
import { PASTE_OFF, PASTE_ON, promptSuspend } from './ui/keys.ts'
import { progressLine } from './ui/progress.ts'
import { ask, isYes } from './ui/prompt.ts'
import { keptAs } from './ui/seed.ts'

const ERASE_LINE_ABOVE = '\u001B[1A\r\u001B[2K'

export interface StartSeedUiOptions {
  /** Prompt output (stdout): the `│` opener above the question. */
  output: TextSink
  /** Progress lines (stderr). */
  progress: TextSink
  /** stdin and stdout are terminals: ask before replacing data; otherwise refuse (the seed service warns). */
  tty: boolean
  /** Shutdown: aborts a pending question. */
  signal: AbortSignal
  /** Stops the splash and releases held output; called once, before the first progress line or question. */
  handOff: () => void
  /** The startup seed question as a terminal prompt (`null`: Esc, or a quit). */
  confirm: (question: StartConfirm, signal: AbortSignal) => Promise<boolean | null>
  /** Without the framed start screen: the startup seed question as one `[y/N]` line on this input (as on main), not the prompt. */
  plainInput?: Readable
  /** A terminal: one spinner line here instead of plain progress lines. */
  spinner?: Writable & { columns?: number }
  /** Held while the spinner line is drawn, so log lines do not break it. */
  holdLogs?: () => () => void
}

export interface StartConfirm {
  title: string
  details: string[]
}

export interface StartSeedUi {
  onSeedProgress: (progress: TransferProgress) => void
  seedConfirm: SeedConfirm | undefined
  /** Startup is over: the spinner line goes, later progress is not printed here and `seedConfirm` refuses without reading stdin (the key handler owns it). */
  finish: () => void
}

function confirmSource(info: SeedConfirmInfo) {
  return info.version === ''
    ? escapeControl(info.label)
    : `${escapeControl(info.label)} ${escapeControl(info.version)}`
}

/** The seed question at start, as a prompt: `<Verb> …?`, the facts below. */
export function startConfirm(info: SeedConfirmInfo): StartConfirm {
  return {
    title: `Replace the database with ${confirmSource(info)}?`,
    details: [
      `It has ${describeLiveData(info)} that did not come from a seed`,
      keptAs(info.memory).replace(/\.$/, ''),
    ],
  }
}

/** The seed question at start without the frame: one line. */
export function startConfirmQuestion(info: SeedConfirmInfo) {
  return `Database has ${describeLiveData(info)} that did not come from a seed. Replace them with ${confirmSource(info)}? ${keptAs(info.memory)} [y/N] `
}

/** Startup seed output for `start`: splash hand-off, progress lines and the seed question. */
export function createStartSeedUi(options: StartSeedUiOptions): StartSeedUi {
  async function askPlain(info: SeedConfirmInfo, input: Readable, both: AbortSignal, signal: AbortSignal) {
    try {
      return isYes(await ask(startConfirmQuestion(info), { input, output: options.output, signal: both }))
    }
    catch (error) {
      if (options.signal.aborted || signal.aborted)
        throw new SidegresError('ABORTED', 'Startup was interrupted', { cause: error })
      throw error
    }
  }
  let starting = true
  let handedOff = false
  let view: PhaseView | null = null
  let releaseLogs: (() => void) | undefined
  let barAboveSpinner = false
  function handOff() {
    if (!handedOff) {
      handedOff = true
      options.handOff()
    }
  }
  return {
    onSeedProgress(progress) {
      if (!starting)
        return
      handOff()
      if (options.spinner !== undefined) {
        if (view === null) {
          view = createPhaseView(options.spinner, { afterLog: false })
          releaseLogs = options.holdLogs?.()
        }
        view.progress(progress.phase, progress.done, progress.total, progress.detail)
        return
      }
      // Without the spinner (no framed start screen): one record per event, as on main.
      options.progress.write(`${progressLine(progress)}\n`)
    },
    seedConfirm: options.tty
      ? async (info, signal) => {
        if (!starting)
          return false
        handOff()
        const both = AbortSignal.any([options.signal, signal])
        if (options.plainInput !== undefined)
          return await askPlain(info, options.plainInput, both, signal)
        view?.pause()
        // The frame opener: the spinner (if any) went with pause().
        options.output.write(`${BAR}\n`)
        try {
          const answer = await options.confirm(startConfirm(info), both)
          if (both.aborted)
            throw new Error('aborted')
          // Esc erased the frame: its opener goes too (the result block brings its own `│`).
          if (answer === null)
            options.output.write(ERASE_LINE_ABOVE)
          return answer === true
        }
        catch (error) {
          if (options.signal.aborted || signal.aborted)
            throw new SidegresError('ABORTED', 'Startup was interrupted', { cause: error })
          throw error
        }
        finally {
          // One `│` between the answered row and the spinner line; both go when startup ends.
          if (view !== null && !both.aborted) {
            options.output.write(`${BAR}\n`)
            barAboveSpinner = true
          }
          view?.resume()
        }
      }
      : undefined,
    finish() {
      starting = false
      view?.stop(true)
      if (view !== null && barAboveSpinner)
        options.output.write(ERASE_LINE_ABOVE)
      view = null
      releaseLogs?.()
      releaseLogs = undefined
    },
  }
}

/**
 * The startup question as a terminal prompt: Ctrl+C and q erase it with its `│` opener, print the quit line, then call
 * `quit` with the reason (`interrupt` for Ctrl+C: exit 130, like the splash).
 */
export function startQuestion(io: { input: KeyInput, output: Writable & { columns?: number, rows?: number }, quit: (reason: QuitReason) => void } & Omit<PromptSuspendOptions, 'input'>): StartSeedUiOptions['confirm'] {
  return async (question, signal) => {
    // The key handler is not running yet: bracketed paste on here, so a pasted `y` cannot answer.
    io.output.write(PASTE_ON)
    // Nor is its Ctrl+Z: the prompt suspends and comes back reading.
    const { suspend, onContinue } = promptSuspend(io)
    try {
      return await confirm({
        input: io.input,
        output: io.output,
        signal,
        suspend,
        onContinue,
        onQuit: (reason) => {
          io.output.write(`${ERASE_LINE_ABOVE}${QUIT_LINE}`)
          io.quit(reason)
        },
      }, { ...question, initialValue: false })
    }
    finally {
      io.output.write(PASTE_OFF)
    }
  }
}

/** The result block after a startup seed on a terminal; `null` when nothing ran. */
export function startSeedResultBlock(startup: SeedStartupResult | null, options: { interactive: boolean }): ResultBlock | null {
  if (startup === null)
    return null
  if (startup.action === 'seeded' || startup.action === 'refreshed')
    return seedResultBlock(startup.result)
  // A startup hint (data replaced outside the seed, changed source, version or params): the TUI way, not the CLI command.
  if (startup.action === 'hint' && startup.summary !== undefined && startup.message !== undefined) {
    return {
      ...neutralResultBlock(capitalize(escapeControl(startup.summary))),
      hint: options.interactive
        ? 'press t for the seed menu'
        : escapeControl(startup.message.slice(startup.summary.length).replace(/^;\s*/, '')),
    }
  }
  if (startup.action === 'skipped-not-empty' && startup.refused === true) {
    return {
      ...neutralResultBlock('Seed cancelled'),
      hint: options.interactive
        ? 'press t for the seed menu'
        : 'run sidegres seed run --yes to replace the data',
    }
  }
  if (startup.action === 'failed') {
    return {
      status: 'error',
      title: `${startup.during === 'refresh'
        ? 'Refresh'
        : 'Seed'} failed: ${escapeControl(startup.error.message.split('\n')[0] ?? '')}`,
      details: [
        { label: 'code', value: startup.error.code },
      ],
      hint: 'the server starts with the data it has; see the log',
    }
  }
  return null
}

export interface SeedBannerInfo {
  label: string
  /** Seeded version; `null` when not seeded. */
  version: string | null
  startup: SeedStartupResult | null
  /** Effective automatic action. */
  auto: SeedAuto
  stale: boolean | null
  newerVersion: string | null
  /** The seeded data was replaced outside the seed (import, restore, reset). */
  detached: boolean
}

/** Value of the banner `seed` row. */
export function seedBannerValue(info: SeedBannerInfo): string {
  const suffixes: string[] = []
  const startup = info.startup
  if (startup?.action === 'refreshed')
    suffixes.push('refreshed')
  if (startup?.action === 'failed') {
    suffixes.push(startup.during === 'refresh'
      ? 'refresh failed, see log'
      : 'failed, see log')
  }
  else if (info.version === null) {
    suffixes.push('not seeded')
  }
  if (info.version !== null && info.stale === true && info.auto !== 'refresh' && startup?.action !== 'refreshed')
    suffixes.push('stale (auto off)')
  if (info.newerVersion !== null)
    suffixes.push(`newer ${escapeControl(info.newerVersion)} available`)
  const head = info.detached
    ? `${escapeControl(info.label)} (data replaced)`
    : info.version === null || info.version === ''
      ? escapeControl(info.label)
      : `${escapeControl(info.label)} ${escapeControl(info.version)}`
  return [head, ...suffixes].join(' · ')
}

type BannerSeedState = Pick<SeedBannerInfo, 'label' | 'version' | 'stale' | 'newerVersion' | 'detached'>

/** The full status (may check staleness under the database lock) at start; later screens read the passive summary. */
async function bannerSeedState(seed: BannerSeedSource, initial: boolean): Promise<BannerSeedState | null> {
  if (!initial) {
    const summary = await seed.summary({ recheckStale: false }).catch(() => null)
    return summary === null
      ? null
      : {
          label: summary.label,
          version: summary.version,
          stale: summary.stale,
          newerVersion: summary.newerVersion,
          detached: summary.detached === true,
        }
  }
  const status = await seed.status().catch(() => null)
  return status === null
    ? null
    : {
        label: status.label,
        version: status.seeded?.version ?? null,
        stale: status.stale,
        newerVersion: status.newerVersion,
        detached: status.seeded?.live === false,
      }
}

export interface BannerSeedSource {
  status: () => Promise<SeedStatus>
  summary: (options: { recheckStale: false }) => Promise<SeedSummary>
}

/**
 * Banner input from the server state; only a failing status read falls back to the startup result. `initial: false`
 * (a later start screen): no startup notes, the data may have changed since (seed, undo), and no staleness check.
 */
export async function seedBannerInfo(server: { seedStartup: SeedStartupResult | null, seed: BannerSeedSource }, auto: SeedAuto, label: string, initial = true): Promise<SeedBannerInfo> {
  const state = await bannerSeedState(server.seed, initial)
  const startup = server.seedStartup
  const version = state !== null
    ? state.version
    : startup?.action === 'seeded' || startup?.action === 'refreshed'
      ? startup.result.version
      : null
  return {
    label: state?.label ?? label,
    version,
    startup: initial
      ? startup
      : null,
    auto,
    stale: state?.stale ?? null,
    newerVersion: state?.newerVersion ?? null,
    detached: state?.detached ?? false,
  }
}

function capitalize(text: string) {
  return text.slice(0, 1).toUpperCase() + text.slice(1)
}
