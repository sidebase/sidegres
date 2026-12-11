import type { SeedRunOptions, SeedService } from '../../../seed/SeedService.ts'
import type { OperationOptions } from '../../../transfer/index.ts'
import type { SeedSummary } from '../../ui/seedMenu.ts'
import type { PhaseView } from '../phases.ts'
import type { TuiSession } from '../ui.ts'
import { access } from 'node:fs/promises'
import { resolve } from 'pathe'
import { SidegresError } from '../../../errors.ts'
import { escapeControl } from '../../ui/format.ts'

export type SeedActionService = Pick<SeedService, 'run' | 'refresh' | 'reset' | 'undo' | 'verify' | 'checkRefreshParams' | 'refreshPreview'>

export interface SeedActionContext {
  session: TuiSession
  service: SeedActionService
  summary: SeedSummary
  /** Server shutdown; aborts prompts and operations. */
  signal: AbortSignal
  /** The `after` command's output lines in the phase view (debug logging); hidden otherwise, like other debug lines. */
  showAfterOutput?: () => boolean
  /** Each `after` output line for the recent log (`g`): the phase view holds the terminal, so it is not printed. */
  recordAfterLine?: (line: string) => void
}

/** Runs `fn` with a phase view fed by its progress; the view ends with the outcome. */
export async function withPhases<T>(session: TuiSession, signal: AbortSignal, fn: (phases: PhaseView, options: OperationOptions) => Promise<T>): Promise<T> {
  const phases = session.phases()
  try {
    const result = await fn(phases, {
      signal,
      onProgress: progress => phases.progress(progress.phase, progress.done, progress.total, progress.detail),
    })
    phases.stop(true)
    return result
  }
  catch (error) {
    phases.stop(false)
    throw error
  }
}

/** `withPhases` for a seed operation with an `after` log: also how many after lines the view showed at the end. */
export async function withAfterPhases<T>(context: Pick<SeedActionContext, 'session' | 'signal' | 'showAfterOutput' | 'recordAfterLine'>, fn: (options: OperationOptions & Pick<SeedRunOptions, 'onAfterLine' | 'onAfterEnd'>, phases: PhaseView) => Promise<T>) {
  let afterShown = 0
  const result = await withPhases(context.session, context.signal, async (phases, options) => {
    const value = await fn({
      ...options,
      ...afterHooks(phases, context.showAfterOutput, context.recordAfterLine),
    }, phases)
    afterShown = phases.afterShown
    return value
  })
  return { result, afterShown }
}

/** SeedRunOptions hooks that feed the phase view's `after` log (its lines only when `showOutput` says so) and `record`. */
function afterHooks(phases: PhaseView, showOutput?: () => boolean, record?: (line: string) => void): Pick<SeedRunOptions, 'onAfterLine' | 'onAfterEnd'> {
  return {
    onAfterLine: (line) => {
      record?.(line)
      if (showOutput?.() === true)
        phases.afterLine(line)
    },
    onAfterEnd: durationMs => phases.afterEnd(durationMs),
  }
}

/** Shutdown during an action: no result block, the shutdown reports it. */
export function isShutdown(error: unknown, signal: AbortSignal) {
  return signal.aborted && error instanceof SidegresError && error.code === 'ABORTED'
}

export async function fileExists(path: string) {
  try {
    await access(path)
    return true
  }
  catch {
    return false
  }
}

interface OutputFile {
  /** Absolute path. */
  file: string
  /** The file exists and the user agreed to overwrite it. */
  force: boolean
}

/** `Enter keeps <value> · Esc cancel`. */
export function keepsHint(value: string) {
  return `Enter keeps ${value} · Esc cancel`
}

/** File name prompt (relative to `cwd`; empty takes `initial`), then an overwrite confirm if it exists. `null`: cancelled. */
export async function askOutputFile(session: TuiSession, options: { message: string, initial: string, cwd: string, exists?: (path: string) => Promise<boolean> }): Promise<OutputFile | null> {
  const name = await session.text({
    title: options.message,
    defaultValue: options.initial,
    hint: keepsHint(options.initial),
  })
  if (name === null)
    return null
  const file = resolve(options.cwd, name.trim() === ''
    ? options.initial
    : name.trim())
  if (!await (options.exists ?? fileExists)(file))
    return { file, force: false }
  const overwrite = await session.confirm({
    title: 'Overwrite the file?',
    details: [
      escapeControl(file),
    ],
    initialValue: false,
  })
  return overwrite === true
    ? { file, force: true }
    : null
}
