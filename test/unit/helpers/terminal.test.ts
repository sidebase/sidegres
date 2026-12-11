import { describe, expect, it } from 'vitest'
import { Terminal } from '../../helpers/terminal.ts'

describe('terminal emulator', () => {
  it('erasing below from the top left corner keeps the screen in the scrollback, like tmux', () => {
    const terminal = new Terminal(20, 3)
    terminal.write('a\nb\nc\n')
    terminal.write('\u001B[9A\r\u001B[Jnew\n')
    expect(terminal.text()).toBe('a\nb\nc\nnew')
  })

  it('erasing below from any other place drops what is below', () => {
    const terminal = new Terminal(20, 4)
    terminal.write('a\nb\nc\n')
    terminal.write('\u001B[2A\r\u001B[Jnew\n')
    expect(terminal.text()).toBe('a\nnew')
  })
})
