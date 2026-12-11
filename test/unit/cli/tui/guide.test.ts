import { stripVTControlCharacters } from 'node:util'
import stringWidth from 'fast-string-width'
import { describe, expect, it } from 'vitest'
import { createGuide, heldLogNote, HOME_FOOTER, renderBlock, supersede } from '../../../../src/cli/tui/guide.ts'
import { neutralResultBlock } from '../../../../src/cli/tui/result.ts'
import { screen, textSink } from '../../../helpers/fakeTty.ts'

describe('guide', () => {
  it('exactly one │ between a collapsed pick and the next block', () => {
    const output = textSink()
    const guide = createGuide(output)
    guide.spacer()
    output.write('◇  Seed menu › Reset\n')
    guide.row()
    guide.spacer()
    guide.spacer()
    output.write('◆  Reset to @seed?\n')
    expect(screen(output.text)).toBe('│\n◇  Seed menu › Reset\n│\n◆  Reset to @seed?')
  })

  it('a flow that left nothing takes its opener back and keeps the footer above', () => {
    const output = textSink()
    const guide = createGuide(output, () => 0, 0)
    output.write(`  ${HOME_FOOTER}\n`)
    guide.spacer()
    guide.end()
    expect(screen(output.text)).toBe(`  ${HOME_FOOTER}`)
  })

  it('output written past the logger counts: the next footer is printed', () => {
    const output = textSink()
    const guide = createGuide(output, () => 0, 0)
    output.write(`  ${HOME_FOOTER}\n`)
    guide.footer()
    expect(screen(output.text)).toBe(`  ${HOME_FOOTER}`)
    output.write('  BUSY: another action is running\n')
    guide.other()
    guide.footer()
    expect(screen(output.text)).toBe(`  ${HOME_FOOTER}\n  BUSY: another action is running\n  ${HOME_FOOTER}`)
  })
})

describe('guide rewind', () => {
  it('a submenu left with Esc takes its row and spacers back; after an action it keeps them', () => {
    const output = textSink()
    const guide = createGuide(output, () => 0, 0)
    output.write(`  ${HOME_FOOTER}\n`)
    const mark = guide.mark()
    guide.spacer()
    output.write('◇  Actions › Seed menu\n')
    guide.row()
    guide.spacer()
    expect(guide.rewind(mark)).toBe(true)
    expect(screen(output.text)).toBe(`  ${HOME_FOOTER}`)
    guide.spacer()
    output.write('◇  Actions › Seed menu\n')
    guide.row()
    guide.spacer()
    output.write('◇  Seed menu › Verify\n')
    guide.row()
    expect(guide.rewind(mark)).toBe(false)
    expect(screen(output.text)).toBe(`  ${HOME_FOOTER}\n│\n◇  Actions › Seed menu\n│\n◇  Seed menu › Verify`)
  })
})

describe('guide start screen', () => {
  it('is last until something else is printed; a flow that showed nothing keeps it last', () => {
    let logged = 0
    const output = textSink()
    const guide = createGuide(output, () => logged, 0, 0)
    expect(guide.atScreen).toBe(true)
    guide.spacer()
    expect(guide.retract()).toBe(true)
    expect(guide.atScreen).toBe(true)
    logged++
    expect(guide.atScreen).toBe(false)
    guide.screen('┌  sidegres\n└  footer\n')
    expect(guide.atScreen).toBe(true)
    guide.spacer()
    output.write('◇  Keys\n')
    guide.block()
    guide.end()
    expect(guide.atScreen).toBe(false)
  })
})

describe('guide end taken back by the start screen', () => {
  it('only a flow\'s └ footer can be taken back; with its │, so the frame continues', () => {
    const output = textSink()
    const guide = createGuide(output, () => 0)
    guide.spacer()
    output.write('◇  Keys\n')
    guide.block()
    guide.end()
    expect(guide.endsFrame).toBe(true)
    guide.takeBackEnd()
    guide.screen('│\n◇  sidegres\n└  footer\n')
    expect(screen(output.text)).toBe('│\n◇  Keys\n│\n◇  sidegres\n└  footer')
    expect(guide.endsFrame).toBe(false)
    expect(guide.atScreen).toBe(true)
  })

  it('takes back every row of a footer that wrapped on a narrow terminal', () => {
    const output = Object.assign(textSink(), { columns: 20 })
    const guide = createGuide(output, () => 0)
    guide.spacer()
    guide.block()
    guide.end()
    const before = output.text.length
    guide.takeBackEnd()
    const rows = Math.ceil(stringWidth(`└  ${HOME_FOOTER}`) / 20)
    expect(rows).toBeGreaterThan(1)
    expect(output.text.slice(before)).toBe(`\u001B[${rows + 1}A\r\u001B[J`)
  })

  it('a flow that showed nothing keeps the └ footer continuable (retract and rewind)', () => {
    const guide = createGuide(textSink(), () => 0)
    guide.spacer()
    guide.block()
    guide.end()
    guide.spacer()
    expect(guide.retract()).toBe(true)
    expect(guide.endsFrame).toBe(true)
    const mark = guide.mark()
    guide.spacer()
    guide.row()
    expect(guide.rewind(mark)).toBe(true)
    expect(guide.endsFrame).toBe(true)
  })
})

describe('held log note', () => {
  it('counts warnings and errors apart, and says nothing without either', () => {
    const plain = (warnings: number, errors: number) => {
      const note = heldLogNote(warnings, errors)
      return note === undefined
        ? undefined
        : stripVTControlCharacters(note)
    }
    expect(plain(0, 0)).toBeUndefined()
    expect(plain(1, 0)).toBe('1 warning in the log below')
    expect(plain(0, 1)).toBe('1 error in the log below')
    expect(plain(2, 1)).toBe('2 warnings, 1 error in the log below')
    expect(plain(1, 3)).toBe('1 warning, 3 errors in the log below')
  })
})

describe('supersede', () => {
  it('turns the old head into ◇, clears its wrapped tail and opens a │ below', () => {
    const output = textSink()
    output.write('◆  Info · refreshes every second\n│  row one\n│  row two\n')
    // Narrowed to 20 columns: the head now takes two rows.
    output.write('')
    const rows = ['◆  Info · refreshes every second', '│  row one', '│  row two']
    const rewrapped = textSink()
    rewrapped.write('◆  Info · refreshes \nevery second\n│  row one\n│  row two\n')
    supersede(rewrapped, rows, 'Info', 20)
    expect(screen(rewrapped.text)).toBe('◇  Info\n\n│  row one\n│  row two\n│')
  })
})

describe('result block labels', () => {
  it('puts labels wider than half the terminal on their own rows, escaped, and keeps every row within the width', () => {
    const label = `check_${'x'.repeat(30)}\u001B[2J`
    const raw = renderBlock(neutralResultBlock('Verify', [
      { label, value: 'ok, with a value that needs to wrap at forty columns' },
      { label: 'rows', value: '12' },
    ]), 40)
    const text = stripVTControlCharacters(raw)
    const rows = text.replace(/\n$/, '').split('\n')
    expect(rows[1]).toMatch(/^│ {2}check_x+/)
    expect(text).toContain('u001b[2J')
    expect(rows).toContain('│  rows')
    expect(rows).toContain('│    12')
    expect(raw).not.toContain('\u001B[2J')
    for (const row of rows)
      expect(stringWidth(row)).toBeLessThanOrEqual(40)
  })
})
