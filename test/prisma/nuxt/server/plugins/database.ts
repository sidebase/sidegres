import { closeDatabase } from '../utils/database.ts'

export default defineNitroPlugin((nitro) => {
  nitro.hooks.hook('close', closeDatabase)
})
