import type { PromptIo } from '../../../../src/cli/tui/prompts.ts'
import { Writable } from 'node:stream'
import { stripVTControlCharacters } from 'node:util'
import stringWidth from 'fast-string-width'
import { describe, expect, it, vi } from 'vitest'
import { confirm, menu, text } from '../../../../src/cli/tui/prompts.ts'
import { FakeTty, flush, screen, useKnownTerminal } from '../../../helpers/fakeTty.ts'

useKnownTerminal()

function setup(prefix = '') {
  const chunks: string[] = [prefix]
  const output = Object.assign(new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk))
      callback()
    },
  }), { columns: 80, rows: 30 })
  const input = new FakeTty()
  const onQuit = vi.fn()
  const controller = new AbortController()
  const io: PromptIo = {
    input,
    output,
    signal: controller.signal,
    onQuit,
  }
  return {
    io,
    input,
    onQuit,
    controller,
    plain: () => screen(chunks.join('')),
    raw: () => chunks.join(''),
    async press(keys: string) {
      await flush()
      input.press(keys)
      await flush()
    },
  }
}

const LETTERS = [
  { value: 'save', label: 'Save' },
  { value: 'export', label: 'Export' },
]

describe('quitting a prompt', () => {
  it.each([
    [
      'Ctrl+C in a menu',
      (io: PromptIo) => menu(io, { title: 'Pick', options: LETTERS }),
      '\u0003',
    ],
    [
      'q in a menu without a q option',
      (io: PromptIo) => menu(io, { title: 'Pick', options: LETTERS }),
      'q',
    ],
    [
      'Ctrl+C in a text field',
      (io: PromptIo) => text(io, { title: 'Name', hint: 'Esc cancel' }),
      '\u0003',
    ],
    [
      'Ctrl+C in a confirm',
      (io: PromptIo) => confirm(io, {
        title: 'Sure?',
        details: ['a fact'],
        initialValue: false,
      }),
      '\u0003',
    ],
    [
      'q in a confirm',
      (io: PromptIo) => confirm(io, { title: 'Sure?', initialValue: false }),
      'q',
    ],
  ])('%s erases the whole frame, then quits', async (_name, open, key) => {
    const t = setup('│\n')
    const answer = open(t.io)
    await t.press(key)
    expect(await answer).toBeNull()
    expect(t.plain()).toBe('│')
    expect(t.onQuit).toHaveBeenCalledOnce()
  })

  it('takes a bracketed paste as one insert: a pasted line break does not submit, tabs become spaces', async () => {
    const t = setup()
    const answer = text(t.io, { title: 'Name', hint: 'Esc cancel' })
    await t.press('x')
    await t.press('\u001B[200~a\tb\r\nc q\u001B[2J\u0007\r\n\u001B[201~')
    await t.press('y')
    await t.press('\r')
    expect(await answer).toBe('xa b c qy')
    expect(t.raw()).not.toContain('\u001B[2J')
    expect(t.onQuit).not.toHaveBeenCalled()
  })

  it('a quit option erases like q instead of collapsing to "Title › Quit"', async () => {
    for (const keys of ['q', '\u001B[A\r']) {
      const t = setup('│\n')
      const answer = menu(t.io, {
        title: 'Actions',
        options: [
          ...LETTERS,
          { value: 'q', label: 'Quit', quits: true },
        ],
      })
      await t.press(keys)
      expect(await answer).toBeNull()
      expect(t.plain()).toBe('│')
      expect(t.onQuit).toHaveBeenCalledOnce()
    }
  })

  it('an abort counts rows as clack wraps them: a field longer than the terminal goes entirely', async () => {
    const t = setup('│\n')
    const answer = text(t.io, {
      title: 'Export file',
      defaultValue: 'x'.repeat(120),
      hint: 'Esc cancel',
    })
    await flush()
    expect(t.plain().split('\n').length).toBeGreaterThan(4)
    t.controller.abort()
    expect(await answer).toBeNull()
    expect(t.plain()).toBe('│')
  })

  it('an abort from outside erases the whole open frame too', async () => {
    const t = setup('│\n')
    const answer = menu(t.io, {
      title: 'Pick',
      header: ['state'],
      options: LETTERS,
    })
    await flush()
    t.controller.abort()
    expect(await answer).toBeNull()
    expect(t.plain()).toBe('│')
    expect(t.onQuit).not.toHaveBeenCalled()
  })
})

describe('menu keys', () => {
  const twelve = Array.from({ length: 12 }, (_, index) => ({ value: `snap-${index + 1}`, label: `snap-${index + 1}` }))

  it('numbers pick rows 1–9 only; Space never picks row 10', async () => {
    const t = setup()
    const answer = menu(t.io, { title: 'Restore which snapshot?', options: twelve, keys: 'numbers' })
    await t.press(' ')
    await t.press('3')
    expect(await answer).toBe('snap-3')
  })

  it('rows past nine show no key and Enter still picks them', async () => {
    const t = setup()
    const answer = menu(t.io, {
      title: 'Restore which snapshot?',
      options: twelve,
      keys: 'numbers',
      initialValue: 'snap-10',
    })
    await flush()
    expect(t.plain()).toMatch(/│ {2}● {4}snap-10/)
    await t.press('\r')
    expect(await answer).toBe('snap-10')
  })

  it('j, k, h and l are no cursor keys: only option letters act', async () => {
    const t = setup()
    const answer = menu(t.io, { title: 'Pick', options: LETTERS })
    await t.press('j')
    await t.press('k')
    await t.press('\r')
    expect(await answer).toBe('save')
  })
})

describe('text hint', () => {
  it('says what Enter does: keeps the default while empty, saves once typed', async () => {
    const t = setup()
    const answer = text(t.io, { title: 'Snapshot name', defaultValue: 'snap-1', hint: 'Enter keeps snap-1 · Esc cancel' })
    await flush()
    expect(t.plain()).toContain('Enter keeps snap-1 · Esc cancel')
    await t.press('x')
    expect(t.plain()).toContain('Enter saves · Esc cancel')
    expect(t.plain()).not.toContain('Enter keeps')
    await t.press('\u007F')
    expect(t.plain()).toContain('Enter keeps snap-1 · Esc cancel')
    await t.press('\r')
    expect(await answer).toBe('snap-1')
  })
})

describe('text control characters', () => {
  it('shows control characters of the default as \\uXXXX and returns the default unchanged', async () => {
    const t = setup()
    const raw = 'a\u001B]0;owned\u0007b'
    const answer = text(t.io, { title: 'Label', defaultValue: raw, hint: `Enter keeps ${raw} · Esc cancel` })
    await flush()
    expect(t.plain()).toContain('Enter keeps a\\u001b]0;owned\\u0007b · Esc cancel')
    expect(t.plain()).toContain('a\\u001b]0;owned\\u0007b')
    await t.press('\r')
    expect(await answer).toBe(raw)
    expect(t.plain()).toContain('› a\\u001b]0;owned\\u0007b')
    expect(t.raw()).not.toContain('\u001B]0;')
  })
})

describe('collapsed answer', () => {
  it('stays narrower than the terminal: a long title gives way, the answer stays', async () => {
    const t = setup()
    const answer = confirm(t.io, { title: `Replace the database with local:/${'very/'.repeat(20)}fixture?`, initialValue: false })
    await t.press('n')
    await t.press('\r')
    expect(await answer).toBe(false)
    const [row = '', ...rest] = t.plain().split('\n')
    expect(rest.join('')).toBe('')
    expect(row).toMatch(/^◇ {2}Replace the database with \S+… › No$/)
    expect(row.length).toBeLessThan(80)
  })
})

describe('ctrl+D in a prompt', () => {
  it.each([
    [
      'a menu',
      (io: PromptIo) => menu(io, { title: 'Pick', options: LETTERS }),
    ],
    [
      'an empty text field',
      (io: PromptIo) => text(io, { title: 'Name', hint: 'Esc cancel' }),
    ],
    [
      'a confirm',
      (io: PromptIo) => confirm(io, { title: 'Sure?', initialValue: false }),
    ],
  ])('in %s cancels like Esc instead of leaving the prompt waiting on a closed reader', async (_name, open) => {
    const t = setup('│\n')
    const answer = open(t.io)
    await t.press('\u0004')
    await expect(Promise.race([
      answer,
      new Promise(resolve => setTimeout(resolve, 200, 'pending')),
    ])).resolves.toBeNull()
    expect(t.plain()).toBe('│')
    expect(t.onQuit).not.toHaveBeenCalled()
  })

  it('in a filled text field deletes forward and keeps the prompt', async () => {
    const t = setup()
    const answer = text(t.io, { title: 'Name', hint: 'Esc cancel' })
    await t.press('ab')
    await t.press('\u001B[D')
    await t.press('\u0004')
    await t.press('\r')
    expect(await answer).toBe('a')
  })
})

describe('ctrl+Z in a prompt', () => {
  it('suspends through the TUI instead of readline, keeps reading and draws the prompt again after SIGCONT', async () => {
    const t = setup()
    const continued: Array<() => void> = []
    const suspend = vi.fn(() => t.io.output.write('\n[1]+  Stopped  sidegres\n$ fg\n'))
    t.io.suspend = suspend
    t.io.onContinue = (listener) => {
      continued.push(listener)
      return () => continued.splice(continued.indexOf(listener), 1)
    }
    const answer = text(t.io, { title: 'Name', hint: 'Esc cancel' })
    await t.press('\u001A')
    expect(suspend).toHaveBeenCalledOnce()
    expect(continued).toHaveLength(1)
    continued[0]?.()
    await flush()
    const after = t.plain().slice(t.plain().indexOf('$ fg'))
    expect(after).toContain('◆  Name')
    await t.press('ab\r')
    expect(await answer).toBe('ab')
    expect(continued).toHaveLength(0)
  })

  it('without a stop (no job control) the prompt stays and reads keys; Esc still cancels', async () => {
    const t = setup('│\n')
    t.io.suspend = vi.fn()
    const answer = menu(t.io, { title: 'Pick', options: LETTERS })
    await t.press('\u001A')
    expect(t.io.suspend).toHaveBeenCalledOnce()
    await t.press('\u001B')
    await expect(Promise.race([
      answer,
      new Promise(resolve => setTimeout(resolve, 200, 'pending')),
    ])).resolves.toBeNull()
  })
})

describe('menu with long labels', () => {
  it('fits each label to the terminal, so the window keeps the focused choice on screen', async () => {
    const t = setup()
    Object.assign(t.io.output, { columns: 40, rows: 24 })
    const options = Array.from({ length: 12 }, (_, index) => ({
      value: `snap-${index}`,
      label: `snap-${index}-a-very-long-snapshot-name-that-does-not-fit-the-terminal`,
    }))
    const answer = menu(t.io, { title: 'Restore', options, keys: 'numbers' })
    await flush()
    const frame = t.raw().split('\n')
    expect(frame.length).toBeLessThanOrEqual(24)
    expect(frame.every(row => stringWidth(stripVTControlCharacters(row)) <= 40)).toBe(true)
    expect(t.plain()).toContain('● 1  snap-0-a-very')
    await t.press('\r')
    expect(await answer).toBe('snap-0')
  })
})
