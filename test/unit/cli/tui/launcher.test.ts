import type { KeyHandlers } from '../../../../src/cli/ui/keys.ts'
import { describe, expect, it, vi } from 'vitest'
import { launcherOptions } from '../../../../src/cli/tui/actions/launcher.ts'
import { SHORTCUT_KEYS } from '../../../../src/cli/ui/keys.ts'

function handlers() {
  return {
    q: {
      run: vi.fn(),
    },
    e: {
      run: vi.fn(),
    },
    t: {
      run: vi.fn(),
    },
    h: {
      run: vi.fn(),
    },
  } satisfies KeyHandlers
}

describe('launcherOptions', () => {
  it('lists enabled shortcuts in help order; the letter is the key', () => {
    expect(launcherOptions(handlers())).toEqual([
      { value: 'e', label: 'Export SQL', hint: 'write the database to a .sql file' },
      { value: 't', label: 'Seed menu', hint: 'seed again, refresh, reset, undo, verify' },
      { value: 'h', label: 'Help', hint: 'all keys' },
      {
        value: 'q',
        label: 'Quit',
        hint: 'stop the server (also Ctrl+C)',
        quits: true,
      },
    ])
  })

  it('fits every option on one line at 80 columns', () => {
    const all = Object.fromEntries(SHORTCUT_KEYS.map(key => [
      key,
      {
        run: () => {},
      },
    ]))
    const options = launcherOptions(all)
    const width = Math.max(...options.map(option => option.label.length))
    for (const option of options) {
      // `│  ● k  ` + padded label + `  ` + hint
      expect(8 + width + 2 + (option.hint?.length ?? 0)).toBeLessThan(80)
    }
  })
})
