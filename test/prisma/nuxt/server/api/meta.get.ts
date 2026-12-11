import type { Prisma } from '../../generated/client.ts'
import { Buffer } from 'node:buffer'
import { database } from '../utils/database.ts'

interface Metadata {
  amount: Prisma.Decimal
  payload: Prisma.JsonValue
  rev: bigint
  bytes: Uint8Array
  seenAt: Date
}

export default defineEventHandler(async () => {
  const rows = await database().client.$queryRaw<Metadata[]>`
    SELECT "amount", "payload", "rev", "bytes", "seenAt" FROM "VerificationMeta" ORDER BY "id"
  `
  return rows.map(row => ({
    amount: row.amount.toFixed(2),
    payload: row.payload,
    rev: row.rev.toString(),
    bytes: Buffer.from(row.bytes).toString('hex'),
    seenAt: row.seenAt.toISOString(),
  }))
})
