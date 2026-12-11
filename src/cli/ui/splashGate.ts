import type { LogLevel } from '../../config/index.ts'

const LEGACY_TERMINAL = /^(?:ansi|cons25|dumb|linux|vt\d+)$/i

/** Cursor movement, clearing and the alternate screen; legacy terminals have none. */
export function supportsCursorControl(term: string | undefined) {
  return !LEGACY_TERMINAL.test(term ?? '')
}

export type SplashEnv = Readonly<Record<string, string | undefined>>

export interface SplashGate {
  splash?: boolean
  env: SplashEnv
  stdoutTty: boolean
  stdinTty: boolean
  logLevel: LogLevel
}

export function shouldShowSplash(gate: SplashGate) {
  return gate.splash !== false
    && gate.stdoutTty
    && gate.stdinTty
    && gate.logLevel !== 'silent'
    && supportsCursorControl(gate.env.TERM)
    && !gate.env.CI
    && !gate.env.SIDEGRES_NO_SPLASH
}
