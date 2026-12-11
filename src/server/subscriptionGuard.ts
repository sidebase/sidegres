import type { Lexeme } from './codeBodies.ts'
import { nameOf, scanStatements } from './codeBodies.ts'

export const SUBSCRIPTION_ERROR = 'logical replication subscriptions are not supported: PGlite cannot load the replication library'

const SUBSCRIPTION_WORD = /\bsubscription\b/i
const COMMAND_WORD = /\b(?:create|alter)\b/i

/** `create|alter subscription` anywhere in the statement: in a body it follows `begin`, `then` and the like. */
function hasSubscriptionCommand(statement: Lexeme[]) {
  return statement.some((lexeme, index) => {
    const word = lexeme.kind === 'word'
      ? lexeme.text.toLowerCase()
      : null
    return (word === 'create' || word === 'alter') && statement[index + 1]?.kind === 'word' && nameOf(statement[index + 1]) === 'subscription'
  })
}

/**
 * In a body, SQL may be built from literal pieces (`format('create %s …', 'subscription')`): both words in literals of
 * one statement count. Bare words do not: `ALTER TABLE subscription` is plain SQL, read by `hasSubscriptionCommand`.
 */
function mayBuildSubscriptionCommand(statement: Lexeme[]) {
  const texts = statement.flatMap(lexeme => lexeme.kind === 'value' && lexeme.literal
    ? [lexeme.text]
    : [])
  return texts.some(text => COMMAND_WORD.test(text)) && texts.some(text => SUBSCRIPTION_WORD.test(text))
}

/**
 * Whether `sql` may run `CREATE` or `ALTER SUBSCRIPTION`, also from a code body (`DO`, `CREATE FUNCTION | PROCEDURE`,
 * `EXECUTE '…'` inside them): PGlite cannot link `libpqwalreceiver`, and the failed load leaves the engine unable to
 * load any later library (text search dictionaries, extensions). Fails closed on unreadable SQL that names a subscription.
 */
export function changesSubscription(sql: string): boolean {
  return scanStatements(sql, {
    mayMatch: text => SUBSCRIPTION_WORD.test(text),
    check: (statement, inBody) => hasSubscriptionCommand(statement) || (inBody && mayBuildSubscriptionCommand(statement)) || null,
    unreadable: () => true,
  }) === true
}
