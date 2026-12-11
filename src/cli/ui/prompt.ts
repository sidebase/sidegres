import type { Readable } from 'node:stream'
import type { TextSink } from './logger.ts'
import { createInterface } from 'node:readline/promises'

/**
 * Writes the question to `output`, reads one line from `input` and returns it trimmed. `signal` rejects the wait.
 * End of input (Ctrl+D) answers `''`.
 */
export async function ask(question: string, streams: { input: Readable, output: TextSink, signal?: AbortSignal }) {
  streams.output.write(question)
  if (streams.input.readableEnded || streams.input.destroyed)
    return ''
  const lines = createInterface({ input: streams.input, terminal: false })
  const closed = new Promise<string>((resolve) => {
    lines.once('close', () => resolve(''))
  })
  try {
    return (await Promise.race([
      lines.question('', streams.signal === undefined
        ? {}
        : { signal: streams.signal }),
      closed,
    ])).trim()
  }
  finally {
    lines.close()
  }
}

export function isYes(answer: string) {
  return /^y(?:es)?$/i.test(answer)
}
