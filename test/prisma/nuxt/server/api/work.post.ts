import { z } from 'zod'
import { Prisma } from '../../generated/client.ts'
import { database } from '../utils/database.ts'

const request = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('write'),
    token: z.string().regex(/^[\w-]{1,80}$/),
    rollback: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('edit'),
    id: z.number().int(),
    body: z.string().nullable(),
  }),
  z.object({
    action: z.literal('delete'),
    id: z.number().int(),
  }),
  z.object({
    action: z.literal('foreign-key'),
  }),
  z.object({
    action: z.literal('query-error'),
  }),
])

export default defineEventHandler(async (event) => {
  const input = await readValidatedBody(event, request.parse)
  const { client } = database()
  try {
    switch (input.action) {
      case 'write': {
        const rollback = new Error('intentional rollback')
        const email = `${input.token}@verify.invalid`
        try {
          const user = await client.$transaction(async (tx) => {
            const author = await tx.user.create({
              data: { email },
            })
            await tx.post.createMany({
              data: [0, 1].map(index => ({
                authorId: author.id,
                title: `${input.token}:${index}`,
                published: false,
              })),
            })
            if (input.rollback) {
              throw rollback
            }
            return author
          })
          return { id: user.id, email: user.email, createdAt: user.createdAt }
        }
        catch (error) {
          if (error === rollback) {
            return { rolledBack: true }
          }
          throw error
        }
      }
      case 'edit':
        return await client.post.update({
          where: { id: input.id },
          data: { body: input.body },
        })
      case 'delete':
        await client.user.delete({
          where: { id: input.id },
        })
        return { deleted: true }
      case 'foreign-key':
        await client.post.create({
          data: { authorId: -1, title: 'invalid' },
        })
        return { unexpected: true }
      case 'query-error':
        await client.$queryRaw`SELECT * FROM "MissingVerificationTable"`
        return { unexpected: true }
    }
  }
  catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      setResponseStatus(event, error.code === 'P2002' || error.code === 'P2003'
        ? 409
        : 422)
      return { code: error.code }
    }
    throw error
  }
})
