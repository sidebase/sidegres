import type { KeyHandler, KeyHandlerOptions, KeyHandlers, KeyOutput } from '../../../src/cli/ui/keys.ts'
import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createKeyHandler, dropStalledInput, emitKeypresses, holdPaste, PASTE_TIMEOUT_MS } from '../../../src/cli/ui/keys.ts'
import { silentLogger } from '../../../src/logger.ts'
import { fakeProcess, FakeTty, flush, textSink } from '../../helpers/fakeTty.ts'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup()
  }
})

function setup(
  handlers: KeyHandlers,
  logger = silentLogger,
  options: Pick<KeyHandlerOptions, 'onActionError' | 'onEscape' | 'onLauncher' | 'ownsInput'> = {},
  outputTty = false,
) {
  const input = new FakeTty()
  const events = new EventEmitter()
  const viewport: Pick<KeyOutput, 'columns' | 'rows' | 'on' | 'off'> = {
    on: (event, listener) => events.on(event, listener),
    off: (event, listener) => events.off(event, listener),
  }
  const output = Object.assign(textSink(), viewport, { isTTY: outputTty })
  const proc = fakeProcess()
  const suspendProcess = vi.fn()
  const keys = createKeyHandler({
    input,
    output,
    handlers,
    logger,
    onProcess: proc.hook,
    suspendProcess,
    ...options,
  })
  cleanups.push(() => keys.close())
  return {
    input,
    output,
    proc,
    keys,
    suspendProcess,
    events,
  }
}

function action() {
  return {
    run: vi.fn(),
  }
}

describe('key handler', () => {
  it('enters raw mode and runs the handler of a pressed key', async () => {
    const u = action()
    const { input } = setup({ u })
    expect(input.isRaw).toBe(true)
    input.press('u')
    await flush()
    expect(u.run).toHaveBeenCalledOnce()
  })

  it('maps Ctrl+C to q and Ctrl+L to l', async () => {
    const q = action()
    const l = action()
    const { input } = setup({ q, l })
    input.press('\u0003')
    await flush()
    input.press('\u000C')
    await flush()
    expect(q.run).toHaveBeenCalledOnce()
    expect(l.run).toHaveBeenCalledOnce()
  })

  it('ignores unknown keys, keys without handler and modified keys', async () => {
    const u = action()
    const { input } = setup({ u })
    input.press('xse\u001Bi')
    await flush()
    expect(u.run).not.toHaveBeenCalled()
  })

  it('runs h like any other shortcut', async () => {
    const h = action()
    const { input, output } = setup({ h })
    input.press('h')
    await flush()
    expect(h.run).toHaveBeenCalledOnce()
    expect(output.text).toBe('')
  })

  it('runs one action at a time; q waits too (only Ctrl+C quits then)', async () => {
    const gate = Promise.withResolvers<void>()
    const u = {
      run: vi.fn(() => gate.promise),
    }
    const q = action()
    const { input, output } = setup({ u, q })
    input.press('u')
    await flush()
    input.press('u')
    await flush()
    expect(u.run).toHaveBeenCalledOnce()
    expect(output.text).toBe('')
    input.press('q')
    await flush()
    expect(q.run).not.toHaveBeenCalled()
    gate.resolve()
    await flush()
    input.press('u')
    await flush()
    expect(u.run).toHaveBeenCalledTimes(2)
  })

  it('logs a failing action and keeps handling keys', async () => {
    const error = vi.fn()
    const u = {
      run: vi.fn(async () => {
        throw new Error('boom')
      }),
    }
    const { input } = setup({ u }, { ...silentLogger, error })
    input.press('u')
    await flush()
    expect(error).toHaveBeenCalledWith('Shortcut failed: boom')
    expect(input.isRaw).toBe(true)
    input.press('u')
    await flush()
    expect(u.run).toHaveBeenCalledTimes(2)
  })

  it('sends action failures to the supplied display callback', async () => {
    const onActionError = vi.fn()
    const error = vi.fn()
    const u = {
      run: () => Promise.reject(new Error('boom')),
    }
    const { input } = setup({ u }, { ...silentLogger, error }, { onActionError })
    input.press('u')
    await flush()
    expect(onActionError).toHaveBeenCalledWith('Shortcut failed: boom')
    expect(error).not.toHaveBeenCalled()
  })

  it('leaves raw mode and ignores keys while paused, then re-enters', async () => {
    const u = action()
    const { input, keys } = setup({ u })
    const gate = Promise.withResolvers<void>()
    const paused = keys.paused(async () => {
      expect(input.isRaw).toBe(false)
      expect(input.isPaused()).toBe(true)
      await gate.promise
      return 7
    })
    await flush()
    input.emit('keypress', 'u', { name: 'u' })
    expect(u.run).not.toHaveBeenCalled()
    gate.resolve()
    expect(await paused).toBe(7)
    expect(input.isRaw).toBe(true)
    expect(input.isPaused()).toBe(false)
    input.press('u')
    await flush()
    expect(u.run).toHaveBeenCalledOnce()
  })

  it('re-enters raw mode after a paused function throws', async () => {
    const { input, keys } = setup({})
    await expect(keys.paused(async () => {
      throw new Error('child failed')
    })).rejects.toThrow('child failed')
    expect(input.isRaw).toBe(true)
  })

  it('restores the terminal on exit and on an uncaught exception', () => {
    for (const event of ['exit', 'uncaughtExceptionMonitor']) {
      const { input, proc } = setup({})
      proc.emit(event)
      expect(input.isRaw).toBe(false)
    }
  })

  it('leaves raw mode while stopped and re-enters it once the stop returns, also on SIGCONT', async () => {
    const { input, proc, suspendProcess } = setup({})
    suspendProcess.mockImplementation(() => expect(input.isRaw).toBe(false))
    input.press('\u001A')
    await flush()
    expect(suspendProcess).toHaveBeenCalledOnce()
    expect(input.isRaw).toBe(true)
    proc.emit('SIGCONT')
    expect(input.isRaw).toBe(true)
  })

  it('re-enters raw mode when Ctrl+Z did not stop the process (no job control: no SIGCONT follows)', async () => {
    const { input, suspendProcess } = setup({})
    input.press('\u001A')
    await flush()
    expect(suspendProcess).toHaveBeenCalledOnce()
    expect(input.rawModes.at(-1)).toBe(true)
  })

  it('close restores raw mode, stops listening and unhooks the process; idempotent', async () => {
    const u = action()
    const { input, keys, proc } = setup({ u })
    keys.close()
    keys.close()
    expect(input.rawModes).toEqual([true, false])
    expect(proc.count('exit') + proc.count('uncaughtExceptionMonitor') + proc.count('SIGCONT')).toBe(0)
    input.resume()
    input.press('u')
    await flush()
    expect(u.run).not.toHaveBeenCalled()
  })

  it('ignores Ctrl+Z on Windows', async () => {
    const input = new FakeTty()
    const keys = createKeyHandler({
      input,
      output: textSink(),
      handlers: {},
      logger: silentLogger,
      onProcess: fakeProcess().hook,
      platform: 'win32',
    })
    cleanups.push(() => keys.close())
    input.press('\u001A')
    await flush()
    expect(input.rawModes).toEqual([true])
  })

  it('stays in raw mode and warns when suspending fails', async () => {
    const warn = vi.fn()
    const input = new FakeTty()
    const keys = createKeyHandler({
      input,
      output: textSink(),
      handlers: {},
      logger: { ...silentLogger, warn },
      onProcess: fakeProcess().hook,
      suspendProcess: () => {
        throw new Error('ENOSYS')
      },
    })
    cleanups.push(() => keys.close())
    input.press('\u001A')
    await flush()
    expect(input.isRaw).toBe(true)
    expect(warn).toHaveBeenCalledWith('Cannot suspend: ENOSYS')
  })

  describe('esc and prompt', () => {
    function escSetup() {
      const input = new FakeTty()
      const output = textSink()
      const onEscape = vi.fn()
      const suspendProcess = vi.fn()
      const proc = fakeProcess()
      const u = action()
      const keys = createKeyHandler({
        input,
        output,
        handlers: { u },
        logger: silentLogger,
        onProcess: proc.hook,
        suspendProcess,
        onEscape,
      })
      cleanups.push(() => keys.close())
      return {
        input,
        output,
        onEscape,
        keys,
        u,
        suspendProcess,
        proc,
      }
    }

    it('decodes arrow keys split across reads and dispatches a bare Esc promptly', async () => {
      const { input, onEscape } = escSetup()
      const onKeypress = vi.fn<(text: string | undefined, key: { name?: string }) => void>()
      input.on('keypress', onKeypress)
      await flush()
      input.press('\u001B')
      input.press('[A\u001B[D')
      expect(onKeypress.mock.calls.map(([, key]) => key.name)).toEqual(['up', 'left'])
      expect(onEscape).not.toHaveBeenCalled()
      input.press('\u001B')
      await vi.waitFor(() => expect(onEscape).toHaveBeenCalledOnce(), { timeout: 250, interval: 10 })
    })
  })
})

describe('key handler: busy', () => {
  it('ignores shortcuts pressed while an action runs', async () => {
    let finish = () => {}
    const e = {
      run: () => new Promise<void>((resolve) => {
        finish = resolve
      }),
    }
    const s = action()
    const { input } = setup({ e, s }, silentLogger)
    input.press('e')
    await flush()
    input.press('s')
    input.press('x')
    await flush()
    expect(s.run).not.toHaveBeenCalled()
    finish()
    await flush()
    input.press('s')
    await flush()
    expect(s.run).toHaveBeenCalledTimes(1)
  })
})

describe('key handler: exclusive', () => {
  it('detaches the listener and keeps shortcuts off while fn runs', async () => {
    const u = action()
    const { input, keys } = setup({ u }, silentLogger)
    const gate = Promise.withResolvers<void>()
    const result = keys.exclusive(async () => {
      // The paste tracker and the Ctrl+C / Ctrl+Z listener.
      expect(input.listenerCount('keypress')).toBe(2)
      await gate.promise
      return 7
    })
    await flush()
    input.press('u')
    await flush()
    expect(u.run).not.toHaveBeenCalled()
    gate.resolve()
    expect(await result).toBe(7)
  })

  it('restores raw mode, resumes input and reattaches after fn resolves', async () => {
    const u = action()
    const { input, keys } = setup({ u })
    await keys.exclusive(async () => {
      // What clack does when a prompt closes.
      input.setRawMode(false)
      input.pause()
    })
    expect(input.isRaw).toBe(true)
    expect(input.isPaused()).toBe(false)
    input.press('u')
    await flush()
    expect(u.run).toHaveBeenCalledOnce()
  })

  it('restores the terminal and shortcuts after fn rejects', async () => {
    const u = action()
    const { input, keys } = setup({ u })
    await expect(keys.exclusive(async () => {
      input.setRawMode(false)
      input.pause()
      throw new Error('prompt failed')
    })).rejects.toThrow('prompt failed')
    expect(input.isRaw).toBe(true)
    expect(input.isPaused()).toBe(false)
    input.press('u')
    await flush()
    expect(u.run).toHaveBeenCalledOnce()
  })

  it('keeps busy when called from a running action', async () => {
    const s = action()
    const gate = Promise.withResolvers<void>()
    let keysRef: KeyHandler | null = null
    const e = {
      run: async () => {
        await keysRef?.exclusive(async () => {})
        await gate.promise
      },
    }
    const { input, keys } = setup({ e, s }, silentLogger)
    keysRef = keys
    input.press('e')
    await flush()
    await flush()
    input.press('s')
    await flush()
    expect(s.run).not.toHaveBeenCalled()
    gate.resolve()
    await flush()
    input.press('s')
    await flush()
    expect(s.run).toHaveBeenCalledOnce()
  })

  it('ctrl+C quits and Ctrl+Z suspends while no other reader owns the input', async () => {
    const q = action()
    let owned = false
    const { input, keys, suspendProcess } = setup({ q }, silentLogger, {
      ownsInput: () => owned,
    })
    const gate = Promise.withResolvers<void>()
    const done = keys.exclusive(async () => {
      owned = true
      input.press('\u0003')
      input.press('\u001A')
      await flush()
      expect(q.run).not.toHaveBeenCalled()
      expect(suspendProcess).not.toHaveBeenCalled()
      owned = false
      input.press('\u001A')
      input.press('\u0003')
      await flush()
      expect(suspendProcess).toHaveBeenCalledOnce()
      expect(q.run).toHaveBeenCalledOnce()
      await gate.promise
    })
    await flush()
    gate.resolve()
    await done
    input.press('\u001A')
    await flush()
    expect(suspendProcess).toHaveBeenCalledTimes(2)
    expect(q.run).toHaveBeenCalledOnce()
  })

  it('does not reattach after close during fn', async () => {
    const { input, keys } = setup({})
    await keys.exclusive(async () => {
      keys.close()
    })
    expect(input.listenerCount('keypress')).toBe(1)
    expect(input.isRaw).toBe(false)
  })
})

describe('key handler: launcher', () => {
  it('opens the launcher on Enter and Space', async () => {
    const onLauncher = vi.fn()
    const { input } = setup({
      u: action(),
    }, silentLogger, { onLauncher })
    input.press('\r')
    await flush()
    input.press(' ')
    await flush()
    expect(onLauncher).toHaveBeenCalledTimes(2)
  })

  it('keeps shortcuts busy until the launcher settles', async () => {
    let finish = () => {}
    const onLauncher = vi.fn(() => new Promise<void>((resolve) => {
      finish = resolve
    }))
    const s = action()
    const { input } = setup({ s }, silentLogger, { onLauncher })
    input.press('\r')
    await flush()
    input.press('s')
    input.press('\r')
    await flush()
    expect(s.run).not.toHaveBeenCalled()
    expect(onLauncher).toHaveBeenCalledOnce()
    finish()
    await flush()
    input.press('s')
    await flush()
    expect(s.run).toHaveBeenCalledOnce()
  })

  it('calls the launcher inside the keypress and reports a throw', async () => {
    const onActionError = vi.fn()
    let calls = 0
    const onLauncher = vi.fn(() => {
      calls++
      throw new Error('boom')
    })
    const s = action()
    const { input } = setup({ s }, silentLogger, { onLauncher, onActionError })
    input.press('\r')
    expect(calls).toBe(1)
    expect(onActionError).toHaveBeenCalledWith('Shortcut failed: boom')
    input.press('s')
    await flush()
    expect(s.run).toHaveBeenCalledOnce()
  })

  it('enter after another key opens the launcher', async () => {
    const onLauncher = vi.fn()
    const { input } = setup({
      u: action(),
    }, silentLogger, { onLauncher })
    input.press('x')
    await flush()
    input.press('\r')
    await flush()
    expect(onLauncher).toHaveBeenCalledOnce()
  })

  it('does not open while another reader owns the input', async () => {
    const onLauncher = vi.fn()
    const { input, keys } = setup({}, silentLogger, { onLauncher })
    const done = keys.exclusive(async () => {
      input.press('\r ')
      await flush()
    })
    await done
    expect(onLauncher).not.toHaveBeenCalled()
  })
})

describe('key handler: paste', () => {
  it('pasted text runs no shortcut and never quits; typed keys still do', async () => {
    const u = action()
    const q = action()
    const { input } = setup({ u, q })
    input.press('\u001B[200~huq\r \u001B[201~')
    await flush()
    expect(u.run).not.toHaveBeenCalled()
    expect(q.run).not.toHaveBeenCalled()
    input.press('u')
    await flush()
    expect(u.run).toHaveBeenCalledOnce()
  })

  it('turns bracketed paste on for a terminal and off on close, around paused and suspend', async () => {
    const { output, keys, input } = setup({}, silentLogger, {}, true)
    expect(output.text).toBe('\u001B[?2004h')
    await keys.paused(async () => {
      expect(output.text.endsWith('\u001B[?2004l')).toBe(true)
    })
    expect(output.text.endsWith('\u001B[?2004h')).toBe(true)
    const before = output.text.length
    input.press('\u001A')
    await flush()
    expect(output.text.slice(before)).toBe('\u001B[?2004l\u001B[?2004h')
    keys.close()
    expect(output.text.endsWith('\u001B[?2004l')).toBe(true)
    expect(setup({}).output.text).toBe('')
  })

  it('q does not quit while an action runs', async () => {
    const gate = Promise.withResolvers<void>()
    const e = {
      run: vi.fn(() => gate.promise),
    }
    const q = action()
    const { input } = setup({ e, q })
    input.press('e')
    await flush()
    input.press('q')
    await flush()
    expect(q.run).not.toHaveBeenCalled()
    input.press('\u0003')
    await flush()
    expect(q.run).toHaveBeenCalledOnce()
    gate.resolve()
  })
})

describe('holdPaste', () => {
  function prompt() {
    const input = new FakeTty()
    emitKeypresses(input)
    const release = holdPaste(input)
    const names: string[] = []
    const listener = (_text: string | undefined, key: { name?: string, ctrl?: boolean } | undefined) => {
      names.push(`${key?.ctrl === true
        ? 'C-'
        : ''}${key?.name ?? '?'}`)
    }
    input.on('keypress', listener)
    return { input, release, names, listener }
  }

  it('drops the prompt listeners a closed prompt left detached mid-paste', async () => {
    const { input, release, listener } = prompt()
    input.press('\u001B[200~ab')
    await flush()
    expect(input.listeners('keypress')).not.toContain(listener)
    release()
    expect(input.listeners('keypress')).not.toContain(listener)
  })

  it('ctrl+C reaches the prompt during a paste without an end marker', async () => {
    const { input, names } = prompt()
    input.press('\u001B[200~ab')
    await flush()
    input.press('\u0003')
    await flush()
    // The start marker reaches it (detached during that emit); the pasted keys do not.
    expect(names).toEqual(['paste-start', 'C-c'])
  })

  it('a slow paste stays a paste past the timeout while keys keep arriving', async () => {
    vi.useFakeTimers()
    try {
      const { input, names } = prompt()
      input.press('\u001B[200~')
      for (const key of 'aqbqc') {
        await vi.advanceTimersByTimeAsync(600)
        input.press(key)
      }
      await vi.advanceTimersByTimeAsync(0)
      expect(names).toEqual(['paste-start'])
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('a paste without an end marker ends after the timeout of silence', async () => {
    vi.useFakeTimers()
    try {
      const { input, names } = prompt()
      input.press('\u001B[200~ab')
      await vi.advanceTimersByTimeAsync(PASTE_TIMEOUT_MS - 100)
      input.press('x')
      await vi.advanceTimersByTimeAsync(0)
      expect(names).toEqual(['paste-start'])
      // x restarted the timer: only silence ends the paste.
      await vi.advanceTimersByTimeAsync(PASTE_TIMEOUT_MS + 100)
      input.press('y')
      await vi.advanceTimersByTimeAsync(0)
      expect(names).toEqual(['paste-start', 'y'])
    }
    finally {
      vi.useRealTimers()
    }
  })
})

describe('dropStalledInput', () => {
  it('drops keys that piled up while the event loop was blocked, says so once, then passes keys again', () => {
    vi.useFakeTimers({
      toFake: ['setInterval', 'clearInterval', 'setImmediate'],
    })
    try {
      let clock = 0
      const input = new FakeTty()
      const keys: string[] = []
      input.on('data', (chunk: Buffer) => keys.push(String(chunk)))
      const onDrop = vi.fn()
      const stop = dropStalledInput(input, {
        onDrop,
        now: () => clock,
      })
      clock += 200
      vi.advanceTimersByTime(200)
      input.emit('data', Buffer.from('a'))
      vi.runOnlyPendingTimers()
      expect(keys).toEqual(['a'])
      // A 5 s statement: the next tick sees the gap before the buffered keys are read.
      clock += 5000
      vi.advanceTimersByTime(200)
      input.emit('data', Buffer.from('yy\r'))
      expect(keys).toEqual(['a'])
      // One loop turn each (setImmediate).
      vi.advanceTimersToNextTimer()
      // The burst came in two reads: still dropped; Ctrl+C gets through.
      input.emit('data', Buffer.from('n\u0003q'))
      expect(keys).toEqual(['a', '\u0003'])
      vi.advanceTimersToNextTimer()
      expect(onDrop).not.toHaveBeenCalled()
      vi.advanceTimersToNextTimer()
      expect(onDrop).toHaveBeenCalledOnce()
      input.emit('data', Buffer.from('b'))
      expect(keys).toEqual(['a', '\u0003', 'b'])
      stop()
      clock += 5000
      vi.advanceTimersByTime(1000)
      input.emit('data', Buffer.from('c'))
      expect(keys).toEqual(['a', '\u0003', 'b', 'c'])
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('drops keys read before the overdue tick runs', () => {
    vi.useFakeTimers({
      toFake: ['setInterval', 'clearInterval', 'setImmediate'],
    })
    try {
      let clock = 0
      const input = new FakeTty()
      const keys: string[] = []
      input.on('data', (chunk: Buffer) => keys.push(String(chunk)))
      const onDrop = vi.fn()
      const stop = dropStalledInput(input, {
        onDrop,
        now: () => clock,
      })
      // A 5 s stall; the data callback runs first, the tick has not.
      clock += 5000
      input.emit('data', Buffer.from('yy\r'))
      expect(keys).toEqual([])
      vi.advanceTimersByTime(200)
      vi.advanceTimersToNextTimer()
      vi.advanceTimersToNextTimer()
      expect(onDrop).toHaveBeenCalledOnce()
      input.emit('data', Buffer.from('b'))
      expect(keys).toEqual(['b'])
      stop()
    }
    finally {
      vi.useRealTimers()
    }
  })
})
