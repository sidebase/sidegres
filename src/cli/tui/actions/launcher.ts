import type { KeyHandlers, ShortcutKey } from '../../ui/keys.ts'
import type { MenuOption } from '../prompts.ts'
import { SHORTCUT_KEYS } from '../../ui/keys.ts'

export const LAUNCHER_TITLE = 'Actions'

/** Short enough for one line at 80 columns; the help shows the full descriptions. */
const ENTRIES: Readonly<Record<ShortcutKey, { label: string, hint: string }>> = {
  e: { label: 'Export SQL', hint: 'write the database to a .sql file' },
  s: { label: 'Save snapshot', hint: 'name it, then save the current data' },
  r: { label: 'Restore snapshot', hint: 'pick a snapshot, then confirm' },
  c: { label: 'Capture changes', hint: 'start, or write the delta file' },
  t: { label: 'Seed menu', hint: 'seed again, refresh, reset, undo, verify' },
  d: { label: 'Toggle debug logging', hint: 'more log output, or back to normal' },
  u: { label: 'Show URLs', hint: 'the connection URLs' },
  g: { label: 'Show recent log', hint: 'recent log, last 1000 lines' },
  l: { label: 'Clear screen', hint: 'also Ctrl+L' },
  p: { label: 'Open psql', hint: 'psql on this server; exit it to come back' },
  h: { label: 'Help', hint: 'all keys' },
  q: { label: 'Quit', hint: 'stop the server (also Ctrl+C)' },
}

/** One option per enabled shortcut, in help order; its letter picks it. */
export function launcherOptions(handlers: KeyHandlers): MenuOption<ShortcutKey>[] {
  return SHORTCUT_KEYS.flatMap(key => handlers[key] === undefined
    ? []
    : [
        {
          value: key,
          label: ENTRIES[key].label,
          hint: ENTRIES[key].hint,
          ...(key === 'q'
            ? { quits: true }
            : {}),
        },
      ])
}

/** The help: the launcher rows plus Enter and Esc, so every action has one label and one hint. */
export function helpEntries(handlers: KeyHandlers): Array<{ key: string, label: string, hint: string }> {
  return [
    { key: 'Enter', label: 'Actions', hint: 'this list as a menu (also Space)' },
    ...launcherOptions(handlers).map(option => ({ key: option.value, label: option.label, hint: option.hint ?? '' })),
    { key: 'Esc', label: 'Start screen, status', hint: 'at home; in a menu or prompt: one level up' },
  ]
}
