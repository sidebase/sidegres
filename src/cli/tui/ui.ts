import type { KeyInput, KeyOutput, Keypress } from '../ui/keys.ts'
import type { CliLogger } from '../ui/logger.ts'
import type { Guide } from './guide.ts'
import type { PhaseView } from './phases.ts'
import type { ConfirmOptions, MenuOptions, PromptIo, TextOptions } from './prompts.ts'
import type { ResultBlock } from './result.ts'
import { Writable } from 'node:stream'
import { styleText } from 'node:util'
import { S_BAR } from '@clack/prompts'
import { escapeControl } from '../ui/format.ts'
import { emitKeypresses } from '../ui/keys.ts'
import { wrapWords } from '../ui/wrap.ts'
import { createGuide, renderBlock } from './guide.ts'
import { createPhaseView } from './phases.ts'
import { confirm, menu, text } from './prompts.ts'

export interface TuiSessionOptions {
  input: KeyInput
  output: KeyOutput
  logger: CliLogger
  /** Aborted on server shutdown; aborts any open prompt. */
  signal: AbortSignal
  /** Ctrl+C anywhere, and `q` outside a text field. */
  onInterrupt: () => void
  /** Ctrl+Z, in a prompt too. */
  onSuspend?: () => void
  /** Subscribes to SIGCONT; returns the unsubscribe. A prompt open then is drawn again. */
  onContinue?: (listener: () => void) => () => void
  /** The frame shared by the sessions of one flow; a session of its own by default. */
  guide?: Guide
}

export interface TuiSession {
  /** Contract B; `null`: Esc. */
  menu: <V extends string>(opts: MenuOptions<V>) => Promise<V | null>
  /** Contract G; `null`: Esc. */
  text: (opts: TextOptions) => Promise<string | null>
  /** `null`: Esc. */
  confirm: (opts: ConfirmOptions) => Promise<boolean | null>
  /** One spinner line for service progress, then the `after` log. */
  phases: () => PhaseView
  /** Renders the result block, then ends the session. */
  result: (block: ResultBlock) => void
  /** Renders a result block and keeps the session open (e.g. a failure followed by a fallback choice). */
  show: (block: ResultBlock) => void
  /** One guided error row per message (e.g. invalid form values). */
  error: (messages: readonly string[]) => void
  /** Flushes held logs without a result (e.g. shutdown). Idempotent. */
  dispose: () => void
  /** Until disposed: it handles Ctrl+C and Ctrl+Z on `input`. */
  readonly active: boolean
}

/** clack writes to a `Writable`; `KeyOutput` is a plain sink. */
class SinkWritable extends Writable {
  readonly #sink: KeyOutput

  constructor(sink: KeyOutput) {
    super({ decodeStrings: false })
    this.#sink = sink
  }

  get columns() {
    return this.#sink.columns
  }

  get rows() {
    return this.#sink.rows
  }

  get isTTY() {
    return 'isTTY' in this.#sink && this.#sink.isTTY === true
  }

  override _write(chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    this.#sink.write(typeof chunk === 'string'
      ? chunk
      : String(chunk))
    callback()
  }
}

/** Dim separator above flushed held log lines; empty when nothing is held. */
export function heldLogSeparator(held: number) {
  return held > 0
    ? `${styleText('dim', `── log (${held} ${held === 1
      ? 'line'
      : 'lines'}) ──`)}\n`
    : ''
}

/** The only module that runs prompts; one session per action round. Holds log output until it ends. */
export function createTuiSession(options: TuiSessionOptions): TuiSession {
  const { input, output, logger, signal } = options
  // A shared guide belongs to a flow, which flushes the held logs when it ends.
  const ownGuide = options.guide === undefined
  const guide = options.guide ?? createGuide(output, () => logger.written)
  const writable = new SinkWritable(output)
  const io: PromptIo = {
    input,
    output: writable,
    signal,
    onQuit: options.onInterrupt,
    ...(options.onSuspend === undefined
      ? {}
      : { suspend: options.onSuspend }),
    ...(options.onContinue === undefined
      ? {}
      : { onContinue: options.onContinue }),
  }
  const release = logger.holdOutput()
  const heldAtStart = logger.held
  let disposed = false
  // A prompt handles Ctrl+C itself: it erases its frame first.
  let prompting = false
  const views: PhaseView[] = []

  function onKeypress(_text: string | undefined, key: Keypress | undefined) {
    if (key?.ctrl !== true || prompting)
      return
    if (key.name === 'c')
      options.onInterrupt()
    else if (key.name === 'z')
      options.onSuspend?.()
  }

  function onResize() {
    writable.emit('resize')
  }

  emitKeypresses(input)
  input.on('keypress', onKeypress)
  output.on?.('resize', onResize)

  /** Prompts leave raw mode off and the input paused: restore both for the next reader. */
  async function ask<T>(fn: () => Promise<T | null>): Promise<T | null> {
    if (disposed || signal.aborted)
      return null
    guide.spacer()
    prompting = true
    try {
      const value = await fn()
      if (value !== null)
        guide.row()
      return value
    }
    finally {
      prompting = false
      if (!disposed && !signal.aborted) {
        input.setRawMode(true)
        input.resume()
      }
    }
  }

  function writeBlock(block: ResultBlock) {
    guide.spacer()
    output.write(renderBlock(block, output.columns))
    guide.block()
  }

  function dispose() {
    if (disposed) {
      return
    }
    disposed = true
    // A thrown action or an abort can skip `stop()`; stopping twice is a no-op.
    for (const view of views.splice(0)) {
      view.stop(false)
    }
    input.off('keypress', onKeypress)
    output.off?.('resize', onResize)
    const separator = ownGuide
      ? heldLogSeparator(logger.held.lines)
      : ''
    if (separator !== '') {
      output.write(separator)
      guide.other()
    }
    release()
  }

  return {
    get active() {
      return !disposed
    },
    menu: opts => ask(() => menu(io, opts)),
    text: opts => ask(() => text(io, opts)),
    confirm: opts => ask(() => confirm(io, opts)),
    phases() {
      // Keys typed while it runs must not echo over the spinner.
      if (!disposed && !signal.aborted) {
        input.setRawMode(true)
        input.resume()
      }
      const view = createPhaseView(writable, { signal, guide })
      views.push(view)
      return view
    },
    result(block) {
      if (disposed) {
        return
      }
      writeBlock({
        ...block,
        heldWarnings: Math.max(block.heldWarnings ?? 0, logger.held.warnings - heldAtStart.warnings),
        heldErrors: Math.max(block.heldErrors ?? 0, logger.held.errors - heldAtStart.errors),
      })
      dispose()
    },
    show(block) {
      if (!disposed)
        writeBlock(block)
    },
    error(messages) {
      if (disposed) {
        return
      }
      for (const message of messages) {
        const [first = '', ...rest] = wrapWords(escapeControl(message), output.columns === undefined
          ? undefined
          : output.columns - 3)
        output.write(`${[
          `${styleText('yellow', S_BAR)}  ${styleText('yellow', first)}`,
          ...rest.map(line => `${styleText('yellow', S_BAR)}  ${styleText('yellow', line)}`),
        ].join('\n')}\n`)
      }
      guide.block()
    },
    dispose,
  }
}
