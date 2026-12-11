import type { Readable } from 'node:stream'
import type { Logger } from '../../logger.ts'
import type { TextSink } from './logger.ts'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { createInterface, emitKeypressEvents } from 'node:readline'
import { PassThrough } from 'node:stream'

/** Help order of view V3. */
export const SHORTCUT_KEYS = [
  'e',
  's',
  'r',
  'c',
  't',
  'd',
  'u',
  'g',
  'l',
  'p',
  'h',
  'q',
] as const
export type ShortcutKey = typeof SHORTCUT_KEYS[number]

export interface KeyAction {
  run: () => unknown
}

/** Keys without a handler (e.g. features of later phases) are neither listed nor active. */
export type KeyHandlers = Partial<Record<ShortcutKey, KeyAction>>

/** A TTY read stream (`process.stdin`) or a fake one in tests. */
export type KeyInput = Readable & {
  isTTY?: boolean
  setRawMode: (mode: boolean) => unknown
}

export interface KeyOutput extends TextSink {
  isTTY?: boolean
  columns?: number
  rows?: number
  on?: (event: 'resize', listener: () => void) => unknown
  off?: (event: 'resize', listener: () => void) => unknown
}

export interface Keypress {
  name?: string
  ctrl?: boolean
  meta?: boolean
  sequence?: string
}

/** Bracketed paste: the terminal marks pasted text, so it never runs as keys. */
export const PASTE_ON = '\u001B[?2004h'
export const PASTE_OFF = '\u001B[?2004l'

const pasting = new WeakMap<Readable, { active: boolean }>()

/** Inside a bracketed paste (between `paste-start` and `paste-end`), or one of those two markers. */
export function isPaste(input: Readable, key: Keypress | undefined) {
  return key?.name === 'paste-start' || key?.name === 'paste-end' || (pasting.get(input)?.active === true && !isCtrlC(key))
}

function isCtrlC(key: Keypress | undefined) {
  return key?.ctrl === true && key.name === 'c'
}

/** A paste whose end marker never arrives ends after this long without input. */
export const PASTE_TIMEOUT_MS = 2000

type Listener = (...args: unknown[]) => void

function isListener(value: unknown): value is Listener {
  return typeof value === 'function'
}

/**
 * Until the returned release: the keypress listeners added later (a clack prompt) get no pasted keys.
 * At `paste-start` they are detached, at `paste-end` (or Ctrl+C, which they then get) attached again in their order.
 * After release they are dropped, not attached: the prompt has closed. `onPaste` gets the pasted text once they are back.
 */
export function holdPaste(input: Readable, onPaste?: (text: string) => void): () => void {
  trackPaste(input)
  const before = new Set(input.listeners('keypress'))
  let detached: Listener[] = []
  let pasted: string[] = []
  function guard(text: string | undefined, key: Keypress | undefined) {
    if (key?.name === 'paste-start' && detached.length === 0) {
      detached = input.listeners('keypress').filter(isListener).filter(listener => !before.has(listener) && listener !== guard)
      pasted = []
      for (const listener of detached)
        input.off('keypress', listener)
    }
    else if (key?.name === 'paste-end') {
      const wasDetached = detached.length > 0
      reattach()
      const text = pasted.join('')
      pasted = []
      if (wasDetached && text !== '')
        onPaste?.(text)
    }
    else if (detached.length > 0 && !isCtrlC(key)) {
      pasted.push(key?.sequence ?? text ?? '')
    }
    else if (isCtrlC(key) && detached.length > 0) {
      // Ctrl+C always reaches the prompt (it quits); listeners attached during an emit miss the current event.
      const listeners = detached
      reattach()
      for (const listener of listeners)
        listener(text, key)
    }
  }
  function reattach() {
    for (const listener of detached)
      input.on('keypress', listener)
    detached = []
  }
  input.on('keypress', guard)
  before.add(guard)
  return () => {
    input.off('keypress', guard)
    detached = []
  }
}

/** Tracks bracketed paste on `input` ahead of every other keypress listener (idempotent). */
function trackPaste(input: Readable) {
  if (pasting.has(input))
    return
  const state = { active: false }
  let timer: ReturnType<typeof setTimeout> | undefined
  pasting.set(input, state)
  // A lost end marker must not leave every key dropped: after this long without input the paste ends for all listeners.
  function arm() {
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (state.active)
        input.emit('keypress', undefined, { name: 'paste-end' })
    }, PASTE_TIMEOUT_MS)
    timer.unref?.()
  }
  input.prependListener('keypress', (_text: string | undefined, key: Keypress | undefined) => {
    if (key?.name === 'paste-start') {
      state.active = true
      arm()
    }
    else if (key?.name === 'paste-end' || isCtrlC(key)) {
      state.active = false
      clearTimeout(timer)
    }
    else if (state.active) {
      // Idle, not absolute: a slow or large paste keeps it alive.
      arm()
    }
  })
}

/** Makes `input` emit `keypress` events (idempotent); a bare ESC is reported after 50 ms. */
export function emitKeypresses(input: Readable) {
  trackPaste(input)
  // Use a separate stream for readline's line reader.
  const decoderOptions = createInterface({
    input: new PassThrough(),
    escapeCodeTimeout: 50,
  })
  emitKeypressEvents(input, decoderOptions)
  decoderOptions.close()
}

/** Bare ESC; readline tells it apart from arrow and other escape sequences. */
function isEscape(key: Keypress) {
  return key.name === 'escape' && key.ctrl !== true
}

/** Hooks into the process, so raw mode is restored however the process ends. Returns the unsubscribe function. */
export type ProcessHook = (event: 'exit' | 'uncaughtExceptionMonitor' | 'SIGCONT', listener: () => void) => () => void

export interface KeyHandlerOptions {
  input: KeyInput
  output: KeyOutput
  handlers: KeyHandlers
  logger: Logger
  onProcess?: ProcessHook
  onActionError?: (message: string) => void
  /** Ctrl+Z: stops the process like a shell would (raw mode swallows the signal). `null`: Ctrl+Z does nothing (Windows). */
  suspendProcess?: (() => void) | null
  /** Right before Ctrl+Z suspends the process. */
  onSuspend?: () => void
  /** Once `suspendProcess` returned or threw: back in the foreground, or it never stopped (signal discarded, kill failed). */
  onResume?: () => void
  /** In `exclusive`: another reader (a session, a prompt) handles Ctrl+C and Ctrl+Z; otherwise this handler does. */
  ownsInput?: () => boolean
  platform?: NodeJS.Platform
  /** ESC at home. */
  onEscape?: () => void
  /** Enter / Space outside help: the action launcher. Called synchronously in the keypress; busy until its result settles. */
  onLauncher?: () => unknown
}

export interface KeyHandler {
  /** Runs `fn` with raw mode off and key handling paused (e.g. a child process using the terminal). */
  paused: <T>(fn: () => Promise<T>) => Promise<T>
  /** Runs `fn` with shortcuts off, so another reader (clack) owns `input`; Ctrl+C and Ctrl+Z work while it does not (`ownsInput`). */
  exclusive: <T>(fn: () => Promise<T>) => Promise<T>
  /** Ctrl+Z: suspends the process (for a reader that owns `input`). */
  suspend: () => void
  /** Restores the terminal and stops listening. Idempotent. */
  close: () => void
}

export const defaultProcessHook: ProcessHook = (event, listener) => {
  process.on(event, listener)
  return () => {
    process.off(event, listener)
  }
}

/** Stops the process like a shell's Ctrl+Z (raw mode swallows the signal); `null` on Windows, which has no SIGTSTP. */
export function defaultSuspendProcess(platform: NodeJS.Platform = process.platform): (() => void) | null {
  return platform === 'win32'
    ? null
    : () => process.kill(process.pid, 'SIGTSTP')
}

export interface PromptSuspendOptions {
  input: KeyInput
  logger: Logger
  onProcess?: ProcessHook
  suspendProcess?: (() => void) | null
}

/**
 * Ctrl+Z for a prompt that owns `input` before the key handler runs (the startup question): raw mode off, stop, then raw
 * mode on and reading again. Without it, readline pauses `input` on SIGCONT and nothing resumes it.
 */
export function promptSuspend(options: PromptSuspendOptions): { suspend: () => void, onContinue: (listener: () => void) => () => void } {
  const { input, logger } = options
  const onProcess = options.onProcess ?? defaultProcessHook
  const suspendProcess = options.suspendProcess !== undefined
    ? options.suspendProcess
    : defaultSuspendProcess()
  function setRaw(mode: boolean) {
    if (input.isTTY !== false)
      input.setRawMode(mode)
  }
  function reading() {
    setRaw(true)
    input.resume()
  }
  return {
    suspend() {
      if (suspendProcess === null)
        return
      setRaw(false)
      try {
        suspendProcess()
      }
      catch (error) {
        logger.warn(`Cannot suspend: ${error instanceof Error
          ? error.message
          : String(error)}`)
      }
      reading()
    },
    onContinue: listener => onProcess('SIGCONT', () => {
      reading()
      listener()
    }),
  }
}

const SHORTCUT_KEY_SET: ReadonlySet<string> = new Set(SHORTCUT_KEYS)

function isShortcutKey(name: string): name is ShortcutKey {
  return SHORTCUT_KEY_SET.has(name)
}

/** Vite-style shortcuts: raw mode on `input`, one action at a time, errors logged. */
export function createKeyHandler(options: KeyHandlerOptions): KeyHandler {
  const { input, handlers, logger } = options
  const onProcess = options.onProcess ?? defaultProcessHook
  let closed = false
  let pausedDepth = 0
  let exclusiveDepth = 0
  let busy = false

  function setRaw(mode: boolean) {
    if (input.isTTY !== false) {
      input.setRawMode(mode)
    }
  }

  // Only on a terminal: fake streams in tests and pipes get no escape codes.
  const bracketPaste = input.isTTY === true && options.output.isTTY === true
  function pasteMode(on: boolean) {
    if (bracketPaste)
      options.output.write(on ? PASTE_ON : PASTE_OFF)
  }

  function restore() {
    try {
      pasteMode(false)
      setRaw(false)
    }
    catch {
      // The terminal may already be gone (e.g. SIGHUP).
    }
  }

  const suspendProcess = options.suspendProcess !== undefined
    ? options.suspendProcess
    : defaultSuspendProcess(options.platform)

  function suspend() {
    if (suspendProcess === null) {
      return
    }
    options.onSuspend?.()
    pasteMode(false)
    setRaw(false)
    try {
      // A stop happens before the kill returns: back in the foreground here, or the signal was discarded (no job control).
      suspendProcess()
    }
    catch (error) {
      logger.warn(`Cannot suspend: ${error instanceof Error
        ? error.message
        : String(error)}`)
    }
    if (!closed && pausedDepth === 0) {
      setRaw(true)
      pasteMode(true)
    }
    options.onResume?.()
  }

  function reportActionError(error: unknown) {
    const message = `Shortcut failed: ${error instanceof Error
      ? error.message
      : String(error)}`
    if (options.onActionError === undefined) {
      logger.error(message)
    }
    else {
      options.onActionError(message)
    }
  }

  function idle() {
    busy = false
  }

  function run(action: KeyAction) {
    busy = true
    void Promise.resolve()
      .then(() => action.run())
      .catch(reportActionError)
      .finally(idle)
  }

  /** Like `run`, but `fn` starts inside the keypress, so it sees the state of this key. */
  function runNow(fn: () => unknown) {
    busy = true
    let result: unknown
    try {
      result = fn()
    }
    catch (error) {
      busy = false
      reportActionError(error)
      return
    }
    void Promise.resolve(result)
      .catch(reportActionError)
      .finally(idle)
  }

  function onKeypress(_text: string | undefined, key: Keypress | undefined) {
    if (closed || pausedDepth > 0) {
      return
    }
    // Punctuation such as `-`, `.` or `/` has no key name.
    if (key?.name === undefined) {
      return
    }
    // Pasted text never runs shortcuts (with bracketed paste; otherwise the busy gate is the fallback).
    if (isPaste(input, key))
      return
    if (isEscape(key)) {
      options.onEscape?.()
      return
    }
    if (key.meta === true) {
      return
    }
    if (key.ctrl === true) {
      if (key.name === 'c') {
        // Quit even while another action runs.
        const quit = handlers.q
        if (quit !== undefined) {
          run(quit)
        }
      }
      else if (key.name === 'l' && handlers.l !== undefined && !busy) {
        run(handlers.l)
      }
      else if (key.name === 'z') {
        suspend()
      }
      return
    }
    // While an action runs only Ctrl+C quits.
    if (key.name === 'q' && handlers.q !== undefined) {
      if (!busy)
        run(handlers.q)
      return
    }
    if (key.name === 'return' || key.name === 'enter' || key.name === 'space') {
      const onLauncher = options.onLauncher
      if (onLauncher !== undefined && !busy) {
        runNow(onLauncher)
      }
      return
    }
    if (!isShortcutKey(key.name)) {
      return
    }
    const action = handlers[key.name]
    if (action === undefined) {
      return
    }
    // While an action runs other shortcuts are ignored, silently (a paste must not spam the screen).
    if (!busy) {
      run(action)
    }
  }

  function onExclusiveKeypress(_text: string | undefined, key: Keypress | undefined) {
    if (closed || pausedDepth > 0 || key?.ctrl !== true || options.ownsInput?.() === true)
      return
    const quit = handlers.q
    if (key.name === 'c' && quit !== undefined) {
      // Not `run`: busy stays set until the exclusive reader is done.
      void Promise.resolve()
        .then(() => quit.run())
        .catch(reportActionError)
    }
    else if (key.name === 'z') {
      suspend()
    }
  }

  const unsubscribe = [
    onProcess('exit', restore),
    onProcess('uncaughtExceptionMonitor', restore),
    onProcess('SIGCONT', () => {
      if (!closed && pausedDepth === 0) {
        setRaw(true)
        pasteMode(true)
      }
    }),
  ]

  emitKeypresses(input)
  input.on('keypress', onKeypress)
  setRaw(true)
  pasteMode(true)
  input.resume()

  return {
    suspend,
    async paused(fn) {
      pausedDepth++
      pasteMode(false)
      setRaw(false)
      input.pause()
      try {
        return await fn()
      }
      finally {
        pausedDepth--
        if (!closed && pausedDepth === 0) {
          setRaw(true)
          pasteMode(true)
          input.resume()
        }
      }
    },
    async exclusive(fn) {
      const wasBusy = busy
      busy = true
      if (exclusiveDepth++ === 0) {
        input.off('keypress', onKeypress)
        input.on('keypress', onExclusiveKeypress)
      }
      try {
        return await fn()
      }
      finally {
        busy = wasBusy
        if (--exclusiveDepth === 0) {
          input.off('keypress', onExclusiveKeypress)
          if (!closed) {
            // clack leaves raw mode off and the input paused.
            if (pausedDepth === 0) {
              setRaw(true)
              input.resume()
            }
            input.on('keypress', onKeypress)
          }
        }
      }
    },
    close() {
      if (closed) {
        return
      }
      closed = true
      input.off('keypress', onKeypress)
      input.off('keypress', onExclusiveKeypress)
      restore()
      input.pause()
      for (const off of unsubscribe) {
        off()
      }
    },
  }
}

const STALL_TICK_MS = 200
const CTRL_C = '\u0003'
const STALL_MS = 1000

/**
 * A long statement blocks the event loop (PGlite runs on it): keys typed meanwhile arrive in one burst afterwards and
 * would run stale actions (a confirm answered seconds later). The first timer tick after a gap of more than a second
 * runs before that input is read; input is dropped until a loop turn reads none, and `onDrop` runs once. Ctrl+C
 * still gets through.
 */
export function dropStalledInput(input: Readable, options: { onDrop: () => void, now?: () => number }) {
  const now = options.now ?? Date.now
  let last = now()
  let dropping = false
  let dropped = false
  // Dropped in the current loop turn: the burst may still be read.
  let droppedThisTurn = false
  const emit = input.emit
  input.emit = function (this: Readable, event: string | symbol, ...args: unknown[]) {
    // Input read before the overdue tick ran (Node may poll first): the gap shows here already.
    if (!dropping && event === 'data' && now() - last > STALL_MS)
      startDropping()
    if (dropping && event === 'data') {
      dropped = true
      droppedThisTurn = true
      const chunk = args[0]
      if (!String(chunk).includes(CTRL_C))
        return false
      return Reflect.apply(emit, this, [
        event,
        typeof chunk === 'string'
          ? CTRL_C
          : Buffer.from(CTRL_C),
      ])
    }
    return Reflect.apply(emit, this, [event, ...args])
  }
  function endTurn() {
    if (droppedThisTurn) {
      droppedThisTurn = false
      setImmediate(endTurn)
      return
    }
    dropping = false
    if (dropped)
      options.onDrop()
    dropped = false
  }
  function startDropping() {
    dropping = true
    droppedThisTurn = false
    last = now()
    setImmediate(endTurn)
  }
  const timer = setInterval(() => {
    const at = now()
    if (at - last > STALL_MS && !dropping)
      startDropping()
    last = at
  }, STALL_TICK_MS)
  timer.unref?.()
  return () => {
    clearInterval(timer)
    input.emit = emit
  }
}
