import type { TextSink } from './logger.ts'
import type { SplashEnv } from './splashGate.ts'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import process from 'node:process'
import { inflateSync } from 'node:zlib'
import { LOGO_MASK, LOGO_PNG } from './splashArt.ts'

const ESC = '\x1B'
const CSI = `${ESC}[`
const RESET = `${CSI}0m`
const HIDE_CURSOR = `${CSI}?25l`
const SHOW_CURSOR = `${CSI}?25h`
const OPEN_SCREEN = `${CSI}?1049h${HIDE_CURSOR}`
const CLOSE_SCREEN = `${CSI}?1049l${SHOW_CURSOR}`
const CLEAR_SCREEN = `${CSI}2J`
const ACCENT = `${CSI}0;38;2;153;116;229m`
const GLOW = `${CSI}0;38;2;204;181;250m`
const DIM = `${CSI}0;2m`
const KITTY_ID = 7353
const GAP = 4
const MAX_ART_ROWS = 18
const WORDMARK_WIDTH = 31
const STARTUP_GRACE_MS = 550
const FRAME_TIME_MS = 48
const ANIMATION_MS = FRAME_TIME_MS * 12
const FULL_STATUS = 'Starting PostgreSQL'
const MASK_SIZE = 160
const MASK_AREA = MASK_SIZE * MASK_SIZE
const QUADRANTS = ' ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█'
const GRAPHICS_TERMINAL = /kitty|ghostty|wezterm/i

const LETTERS: Readonly<Record<string, readonly string[]>> = {
  S: ['111', '100', '111', '001', '111'],
  I: ['111', '010', '010', '010', '111'],
  D: ['110', '101', '101', '101', '110'],
  E: ['111', '100', '110', '100', '111'],
  G: ['111', '100', '101', '101', '111'],
  R: ['110', '101', '110', '101', '101'],
}
const WORDMARK = Array.from({ length: 5 }, (_, y) =>
  Array.from('SIDEGRES', letter => LETTERS[letter]?.[y] ?? '000').join('0'))

export type Graphics = 'kitty' | 'tmux-kitty' | 'text'
/** Runs `tmux <args>` and returns trimmed stdout, `undefined` on failure. */
export type TmuxQuery = (args: readonly string[], signal?: AbortSignal) => Promise<string | undefined>

function isSet(value: string | undefined) {
  return value !== undefined && value !== ''
}

function runTmux(args: readonly string[], signal?: AbortSignal) {
  return new Promise<string | undefined>((resolve) => {
    execFile('tmux', [...args], { encoding: 'utf8', timeout: 250, signal }, (error, stdout) => {
      resolve(error === null
        ? stdout.trim()
        : undefined)
    })
  })
}

/** Kitty graphics where the terminal speaks it (inside tmux only with passthrough on), text otherwise. */
export async function detectGraphics(env: SplashEnv, tmux: TmuxQuery = runTmux, signal?: AbortSignal): Promise<Graphics> {
  const recognized = isSet(env.KITTY_WINDOW_ID)
    || isSet(env.WEZTERM_PANE)
    || GRAPHICS_TERMINAL.test(`${env.TERM ?? ''} ${env.TERM_PROGRAM ?? ''}`)
  if (!isSet(env.TMUX)) {
    return recognized
      ? 'kitty'
      : 'text'
  }
  const client = recognized
    || GRAPHICS_TERMINAL.test(await tmux(['display-message', '-p', '#{client_termname} #{client_termfeatures}'], signal) ?? '')
  if (!client) {
    return 'text'
  }
  const passthrough = await tmux(['show-options', '-Av', 'allow-passthrough'], signal)
  return passthrough === 'on' || passthrough === 'all'
    ? 'tmux-kitty'
    : 'text'
}

function kittyCommand(sequence: string, passthrough: boolean) {
  return passthrough
    ? `${ESC}Ptmux;${sequence.replaceAll(ESC, ESC + ESC)}${ESC}\\`
    : sequence
}

export function kittyImage(columns: number, rows: number, passthrough: boolean) {
  const chunks = LOGO_PNG.match(/.{1,4096}/g) ?? []
  return chunks.map((chunk, index) => {
    const first = index === 0
      ? `a=T,f=100,q=2,C=1,i=${KITTY_ID},c=${columns},r=${rows},`
      : ''
    const more = Number(index < chunks.length - 1)
    return kittyCommand(`${ESC}_G${first}m=${more};${chunk}${ESC}\\`, passthrough)
  }).join('')
}

/** Removes the image and frees its data. */
export function kittyDelete(passthrough: boolean) {
  return kittyCommand(`${ESC}_Ga=d,d=I,i=${KITTY_ID},q=2${ESC}\\`, passthrough)
}

function position(row: number, column = 0) {
  return `${CSI}${row + 1};${column + 1}H`
}

let decodedMask: Buffer | null = null

function logoMask() {
  decodedMask ??= inflateSync(Buffer.from(LOGO_MASK, 'base64'))
  return decodedMask
}

function logoCells(columns: number, rows: number) {
  const mask = logoMask()
  const width = columns * 2
  const height = rows * 2
  const sampled = Array.from({ length: height }, (_, y) =>
    Array.from({ length: width }, (_, x) => {
      const x0 = Math.floor(x * MASK_SIZE / width)
      const x1 = Math.floor((x + 1) * MASK_SIZE / width)
      const y0 = Math.floor(y * MASK_SIZE / height)
      const y1 = Math.floor((y + 1) * MASK_SIZE / height)
      let body = 0
      let eyes = 0
      let marks = 0
      for (let my = y0; my < y1; my++) {
        for (let mx = x0; mx < x1; mx++) {
          const i = my * MASK_SIZE + mx
          body += mask[i] ?? 0
          eyes += mask[i + MASK_AREA] ?? 0
          marks += mask[i + MASK_AREA * 2] ?? 0
        }
      }
      const area = (x1 - x0) * (y1 - y0)
      return body + marks >= 115 * area || eyes >= 79 * area
    }))
  return Array.from({ length: rows }, (_, row) =>
    Array.from({ length: columns }, (_, col) => {
      let bits = 0
      for (let y = 0; y < 2; y++) {
        for (let x = 0; x < 2; x++) {
          if (sampled[row * 2 + y]?.[col * 2 + x] === true) {
            bits |= 1 << (y * 2 + x)
          }
        }
      }
      return QUADRANTS[bits] ?? ' '
    }).join(''))
}

/** Sweeps a highlight across `text`; `split` is where "gres" starts. */
function paintTitle(text: string, split: number, progress: number, color: boolean) {
  if (!color) {
    return text
  }
  const sweep = Math.floor((1.16 * progress - 0.03) * text.length)
  let painted = ''
  let current = ''
  Array.from(text).forEach((char, x) => {
    const style = x >= sweep && x < sweep + 4
      ? GLOW
      : x < split
        ? RESET
        : ACCENT
    if (style !== current) {
      painted += style
      current = style
    }
    painted += char
  })
  return painted + RESET
}

function center(text: string, width: number) {
  const left = Math.floor((width - text.length) / 2)
  return ' '.repeat(left) + text + ' '.repeat(width - text.length - left)
}

function titleRows(layout: SplashLayout, progress: number, color: boolean) {
  const { titleWidth, blockTitle, status } = layout
  const wordmark = blockTitle
    ? WORDMARK.filter((_, y) => y % 2 === 0).map((upper, y) => {
        const lower = WORDMARK[y * 2 + 1]
        const cells = Array.from(upper, (bit, x) =>
          ' ▄▀█'[Number(bit) * 2 + Number(lower?.[x] ?? 0)]).join('')
        const padding = Math.floor((titleWidth - WORDMARK_WIDTH) / 2)
        return paintTitle(center(cells, titleWidth), padding + 16, progress, color)
      })
    : [
        center(titleWidth >= 15
          ? 'S I D E G R E S'
          : 'Sidegres', titleWidth),
      ]
  const dots = progress === 1
    ? 3
    : 1 + Math.floor(progress * 6) % 3
  const label = center(status + '.'.repeat(dots).padEnd(3), titleWidth)
  return [
    ...wordmark,
    ' '.repeat(titleWidth),
    color
      ? `${DIM}${label}${RESET}`
      : label,
  ]
}

export interface SplashLayout {
  wide: boolean
  blockTitle: boolean
  artRows: number
  artWidth: number
  titleWidth: number
  status: string
  left: number
  top: number
  logoOffset: number
}

export function splashLayout(columns: number, rows: number): SplashLayout | null {
  if (columns < 14 || rows < 9) {
    return null
  }
  const available = columns - 4
  const wide = columns >= 72 && rows >= 14
  const blockTitle = wide || (available >= WORDMARK_WIDTH && rows >= 18)
  const titleRows = blockTitle ? 5 : 3
  const status = available >= FULL_STATUS.length + 3
    ? FULL_STATUS
    : available >= 11
      ? 'Starting'
      : 'Booting'
  const fittedArtRows = wide
    ? Math.min(MAX_ART_ROWS, Math.floor((available - GAP - WORDMARK_WIDTH) / 2), rows - 2)
    : Math.min(MAX_ART_ROWS, Math.floor(available / 2), rows - titleRows - 3)
  const artRows = fittedArtRows >= 5
    ? fittedArtRows
    : 0
  const artWidth = artRows * 2
  const titleWidth = wide
    ? WORDMARK_WIDTH
    : Math.min(available, Math.max(artWidth, blockTitle ? WORDMARK_WIDTH : 15, status.length + 3))
  const width = wide
    ? artWidth + GAP + titleWidth
    : titleWidth
  const height = wide
    ? artRows
    : titleRows + (artRows === 0
      ? 0
      : artRows + 1)
  return {
    wide,
    blockTitle,
    artRows,
    artWidth,
    titleWidth,
    status,
    left: Math.floor((columns - width) / 2),
    top: Math.floor((rows - height) / 2),
    logoOffset: wide
      ? 0
      : Math.floor((titleWidth - artWidth) / 2),
  }
}

export interface FrameOptions {
  progress: number
  color: boolean
  nativeImage: boolean
}

export function renderSplashFrame(layout: SplashLayout, options: FrameOptions): string[] {
  const { wide, artRows, artWidth, titleWidth, left, logoOffset } = layout
  const { progress, color, nativeImage } = options
  const margin = ' '.repeat(left)
  const title = titleRows(layout, progress, color)
  if (artRows === 0) {
    return title.map(row => margin + row)
  }
  const art = nativeImage
    ? Array.from({ length: artRows }, () => ' '.repeat(artWidth))
    : logoCells(artWidth, artRows)
  const paintArt = (row: string) => color && !nativeImage
    ? `${ACCENT}${row}${RESET}`
    : row
  if (!wide) {
    const artLeft = ' '.repeat(logoOffset)
    const artRight = ' '.repeat(titleWidth - artWidth - logoOffset)
    return [
      ...art.map(row => artLeft + paintArt(row) + artRight),
      ' '.repeat(titleWidth),
      ...title,
    ].map(row => margin + row)
  }
  const titleTop = Math.floor((artRows - title.length) / 2)
  return art.map((row, y) => `${margin}${paintArt(row)}${' '.repeat(GAP)}${title[y - titleTop] ?? ' '.repeat(titleWidth)}`)
}

export interface SplashOutput extends TextSink {
  columns?: number
  rows?: number
  on?: (event: 'resize', listener: () => void) => unknown
  off?: (event: 'resize', listener: () => void) => unknown
}

export interface OutputHold {
  /** Holds writes to `target` until `release()`, then passes them through. */
  wrap: (target: TextSink) => TextSink
  /** Flushes held writes in order. Idempotent. */
  release: () => void
}

/** Keeps log lines from tearing the animation. */
export function createOutputHold(): OutputHold {
  const held: Array<readonly [TextSink, string]> = []
  let released = false
  return {
    wrap: target => ({
      write(chunk: string) {
        if (released) {
          return target.write(chunk)
        }
        held.push([target, chunk])
        return true
      },
    }),
    release() {
      released = true
      for (const [target, chunk] of held.splice(0)) {
        target.write(chunk)
      }
    },
  }
}

export interface SplashInput {
  isTTY?: boolean
  isRaw?: boolean
  readableFlowing: boolean | null
  setRawMode: (mode: boolean) => unknown
  on: (event: 'data', listener: (chunk: Buffer | string) => void) => unknown
  off: (event: 'data', listener: (chunk: Buffer | string) => void) => unknown
  resume: () => unknown
  pause: () => unknown
}

const CTRL_C = '\x03'

export interface SplashOptions {
  output: SplashOutput
  env: SplashEnv
  color: boolean
  /** Released by `stop()` (or at once when it does not fit). */
  hold?: OutputHold
  tmux?: TmuxQuery
  /** Swallows keys while animating so they do not echo into the frame. */
  input?: SplashInput
  /** Ctrl+C while `input` is raw. */
  onInterrupt?: () => void
  /** Registers a process exit hook; returns its remover. */
  onExit?: (listener: () => void) => () => void
}

function processExitHook(listener: () => void) {
  process.on('exit', listener)
  return () => {
    process.off('exit', listener)
  }
}

function muteInput(input: SplashInput | undefined, onInterrupt: (() => void) | undefined) {
  if (input?.isTTY !== true) {
    return () => {}
  }
  const wasRaw = input.isRaw === true
  const wasFlowing = input.readableFlowing === true
  function discard(chunk: Buffer | string) {
    if (String(chunk).includes(CTRL_C)) {
      onInterrupt?.()
    }
  }
  input.setRawMode(true)
  input.on('data', discard)
  input.resume()
  return () => {
    input.off('data', discard)
    input.setRawMode(wasRaw)
    if (!wasFlowing) {
      input.pause()
    }
  }
}

export function startSplash(options: SplashOptions) {
  const { output, color } = options
  const viewport = () => splashLayout(output.columns ?? 80, output.rows ?? 24)
  if (viewport() === null) {
    options.hold?.release()
    return null
  }
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout>
  let done = false
  let startedAt: number | undefined
  let progress = 0
  let graphics: Graphics = 'text'
  let image: Graphics = 'text'
  let restoreInput = () => {}
  let removeExitHook = () => {}

  function deleteImage() {
    if (image === 'text') {
      return ''
    }
    const sequence = kittyDelete(image === 'tmux-kitty')
    image = 'text'
    return sequence
  }

  function stop() {
    if (done) {
      return
    }
    done = true
    clearTimeout(timer)
    abort.abort()
    removeExitHook()
    if (startedAt !== undefined) {
      output.off?.('resize', resize)
      restoreInput()
      output.write(`${deleteImage()}${color ? RESET : ''}${CLOSE_SCREEN}`)
    }
    options.hold?.release()
  }

  function draw(nextProgress: number, prefix = '') {
    const layout = viewport()
    if (layout === null) {
      stop()
      return
    }
    progress = nextProgress
    const mode = layout.artRows > 0
      ? graphics
      : 'text'
    const nativeImage = mode !== 'text'
    const frame = renderSplashFrame(layout, { progress, color, nativeImage })
    const moveImage = prefix !== '' || image !== mode
    const previousImage = moveImage
      ? deleteImage()
      : ''
    const pixels = moveImage && nativeImage
      ? position(layout.top, layout.left + layout.logoOffset) + kittyImage(layout.artWidth, layout.artRows, mode === 'tmux-kitty')
      : ''
    image = mode
    output.write(previousImage + prefix + position(layout.top) + frame.join('\r\n') + pixels)
  }

  function progressAt(start: number) {
    return Math.min((performance.now() - start) / ANIMATION_MS, 1)
  }

  function resize() {
    if (startedAt !== undefined) {
      draw(progressAt(startedAt), CLEAR_SCREEN)
    }
  }

  function tick(start: number) {
    if (progress === 1) {
      return
    }
    draw(progressAt(start))
    if (!done && progress < 1) {
      timer = setTimeout(tick, FRAME_TIME_MS, start)
    }
  }

  function show() {
    if (done || startedAt !== undefined) {
      return
    }
    clearTimeout(timer)
    if (viewport() === null) {
      stop()
      return
    }
    const start = performance.now()
    startedAt = start
    restoreInput = muteInput(options.input, () => {
      stop()
      options.onInterrupt?.()
    })
    output.on?.('resize', resize)
    draw(0, OPEN_SCREEN + CLEAR_SCREEN)
    timer = setTimeout(tick, FRAME_TIME_MS, start)
    if (color) {
      void detectGraphics(options.env, options.tmux, abort.signal)
        .catch((): Graphics => 'text')
        .then((mode) => {
          if (!done && mode !== 'text') {
            graphics = mode
            draw(progressAt(start))
          }
        })
    }
  }

  const revealAt = performance.now() + STARTUP_GRACE_MS
  timer = setTimeout(() => {
    if (performance.now() - revealAt > FRAME_TIME_MS) {
      // Give startup I/O a turn after a blocked event loop.
      timer = setTimeout(show, FRAME_TIME_MS * 2)
      return
    }
    show()
  }, STARTUP_GRACE_MS)
  removeExitHook = (options.onExit ?? processExitHook)(stop)
  return { show, stop }
}
