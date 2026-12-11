import { readFile, rm } from 'node:fs/promises'
import { z } from 'zod'
import { homePaths } from './paths.ts'
import { errorCode } from './process.ts'
import { CAPTURE_BASELINE, deleteSnapshot, readSnapshotMetadata, snapshotFiles } from './snapshots.ts'

export const captureStateSchema = z.object({
  baseline: z.literal(CAPTURE_BASELINE),
  startedAt: z.iso.datetime(),
})

export type CaptureState = z.infer<typeof captureStateSchema>

export interface CaptureFile {
  state: CaptureState | null
  /** Set when capture metadata exists but is invalid. */
  problem: string | null
}

export async function readCaptureFile(homeDir: string): Promise<CaptureFile> {
  const snapshot = await readSnapshotMetadata(homeDir, CAPTURE_BASELINE)
  if (snapshot?.captureStartedAt !== undefined) {
    return {
      state: { baseline: CAPTURE_BASELINE, startedAt: snapshot.captureStartedAt },
      problem: null,
    }
  }
  const file = homePaths(homeDir).capture
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT') {
      const problem = snapshot === null
        ? `${snapshotFiles(homeDir, CAPTURE_BASELINE).meta} is not valid capture metadata`
        : null
      return { state: null, problem }
    }
    throw error
  }
  let json: unknown
  try {
    json = JSON.parse(raw)
  }
  catch (error) {
    return { state: null, problem: `${file} is not valid JSON (${error instanceof Error
      ? error.message
      : String(error)})` }
  }
  const result = captureStateSchema.safeParse(json)
  return result.success
    ? { state: result.data, problem: null }
    : { state: null, problem: `${file} is not a capture state (${z.prettifyError(result.error).replaceAll('\n', ' ')})` }
}

/** `null` when no capture is active. Invalid metadata is passed to `warn`. */
export async function readCaptureState(homeDir: string, warn: (message: string) => void): Promise<CaptureState | null> {
  const { state, problem } = await readCaptureFile(homeDir)
  if (problem !== null) {
    warn(`ignoring the capture: ${problem}`)
  }
  return state
}

export async function deleteCapture(homeDir: string) {
  const { capture: legacy } = homePaths(homeDir)
  // Retire the legacy marker before removing any baseline files.
  await rm(legacy, { force: true })
  await deleteSnapshot(homeDir, CAPTURE_BASELINE)
}
