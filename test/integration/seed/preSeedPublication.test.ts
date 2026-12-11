import type { TransferProgress } from '../../../src/transfer/index.ts'
import { mkdirSync, rmSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { afterAll, describe, expect, it } from 'vitest'
import { readSnapshot, snapshotFiles } from '../../../src/home/index.ts'
import { harness, HEAVY_TIMEOUT_MS, rejection, seedDirs } from './helpers.ts'

afterAll(() => seedDirs.cleanup())

const STAGED = /^@pre-seed\.next-[0-9a-f]{8}$/

async function stagedNames(homeDir: string) {
  const entries = await readdir(snapshotFiles(homeDir, '@pre-seed').dir).catch(() => [])
  return entries.filter(entry => entry.endsWith('.json')).map(entry => entry.slice(0, -'.json'.length)).filter(name => STAGED.test(name))
}

describe('seedService.run publishes @pre-seed', () => {
  it('writes the complete new @pre-seed before the swap', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      initial: `CREATE TABLE keep (id int); INSERT INTO keep VALUES (1);`,
      confirm: async () => true,
    })
    try {
      const atSwap: number[] = []
      const pending: Promise<void>[] = []
      const result = await target.service.run({
        onProgress: (update: TransferProgress) => {
          if (update.phase === 'swap')
            pending.push(stagedNames(target.homeDir).then(names => void atSwap.push(names.length)))
        },
      })
      await Promise.all(pending)
      expect(atSwap.length).toBeGreaterThan(0)
      expect(atSwap.every(count => count === 1)).toBe(true)
      expect(result.preSeedSnapshot).toBe(true)
      expect(await readSnapshot(target.homeDir, '@pre-seed')).toMatchObject({ tableCount: 1, rowCount: 1 })
      expect(await stagedNames(target.homeDir)).toEqual([])
    }
    finally {
      await target.close()
    }
  })

  it('keeps the staged snapshot and warns when it cannot replace @pre-seed', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      initial: `CREATE TABLE keep (id int); INSERT INTO keep VALUES (1);`,
      confirm: async () => true,
    })
    try {
      const result = await target.service.run({
        onProgress: (update: TransferProgress) => {
          if (update.phase === 'swap')
            mkdirSync(snapshotFiles(target.homeDir, '@pre-seed').meta, { recursive: true })
        },
      })
      expect(result.preSeedSnapshot).toBe(false)
      const [recovery] = await stagedNames(target.homeDir)
      expect(recovery).toBeDefined()
      expect(await readSnapshot(target.homeDir, recovery ?? '')).toMatchObject({ tableCount: 1, rowCount: 1 })
      expect(target.logs.some(line => line.includes(`sidegres snapshot restore ${recovery}`))).toBe(true)
    }
    finally {
      await target.close()
    }
  })

  it('never touches an earlier recovery snapshot when a later seed fails', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      initial: `CREATE TABLE keep (id int); INSERT INTO keep VALUES (1);`,
      confirm: async () => true,
    })
    try {
      const blocker = snapshotFiles(target.homeDir, '@pre-seed').meta
      await target.service.run({
        onProgress: (update: TransferProgress) => {
          if (update.phase === 'swap')
            mkdirSync(blocker, { recursive: true })
        },
      })
      const recovery = await stagedNames(target.homeDir)
      expect(recovery).toHaveLength(1)
      const before = await readSnapshot(target.homeDir, recovery[0] ?? '')
      rmSync(blocker, { recursive: true })

      const controller = new AbortController()
      const error = await rejection(target.service.run({
        confirm: true,
        signal: controller.signal,
        onProgress: (update: TransferProgress) => {
          if (update.phase === 'swap')
            controller.abort()
        },
      }))
      expect(error.code).toBe('ABORTED')
      expect(await stagedNames(target.homeDir)).toEqual(recovery)
      expect(await readSnapshot(target.homeDir, recovery[0] ?? '')).toEqual(before)
    }
    finally {
      await target.close()
    }
  })
})
