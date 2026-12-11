import { z } from 'zod'
import { database } from '../utils/database.ts'

export default defineEventHandler(async (event) => {
  const { skip, take } = await getValidatedQuery(event, z.object({
    skip: z.coerce.number().int().min(0).default(0),
    take: z.coerce.number().int().min(1).max(100).default(10),
  }).parse)
  return database().client.post.findMany({
    where: { published: true },
    orderBy: { id: 'asc' },
    include: { author: true, tags: true },
    skip,
    take,
  })
})
