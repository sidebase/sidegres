import { sqlLexemes } from './sqlTokens.ts'

export const CREATE_DATABASE_ERROR = 'CREATE DATABASE is not supported: the server serves only the main database and the Prisma shadow database'

/** Whether a statement of `sql` is `CREATE DATABASE`: it would succeed in PGlite, but nobody could connect to it. */
export function createsDatabase(sql: string): boolean {
  let index = 0
  let create = false
  for (const lexeme of sqlLexemes(sql)) {
    if (lexeme.kind === 'unreadable')
      return false
    if (lexeme.kind === 'end') {
      index = 0
      continue
    }
    const word = lexeme.kind === 'word'
      ? lexeme.text.toLowerCase()
      : null
    if (index === 0)
      create = word === 'create'
    else if (index === 1 && create && word === 'database')
      return true
    index++
  }
  return false
}
