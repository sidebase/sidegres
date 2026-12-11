import { database } from '../utils/database.ts'

export default defineEventHandler(async () => {
  const { client, id, pool } = database()
  const count = await client.user.count()
  return {
    count,
    id,
    total: pool.totalCount,
    idle: pool.idleCount,
    waiting: pool.waitingCount,
    revision: 'initial',
  }
})
