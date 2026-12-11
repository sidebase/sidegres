import { quoteIdent } from '../../sql/identifiers.ts'

export { quoteIdent }

/** `"schema"."name"`; also the table id used by the delta plan and the foreign-key order. */
export function qualified(schema: string, name: string) {
  return `${quoteIdent(schema)}.${quoteIdent(name)}`
}
