import type { Database, LockOwner } from '../database/index.ts'
import type { Logger } from '../logger.ts'
import type { FrontendMessage } from '../protocol/index.ts'
import type { BorrowSql } from './borrowSql.ts'
import { BackendMessageType, FrontendMessageType, hasBackendMessage, OTHER_MESSAGE_TYPE, readFinalStatus, sync, TARGET_STATEMENT, TransactionStatus } from '../protocol/index.ts'
import { classifyBorrowSql } from './borrowSql.ts'

/**
 * "Borrowing": a connection that waits for another connection's idle open transaction runs inside that transaction.
 *
 * Why: app code that queries on a second client inside a transaction (e.g. the global Prisma client inside
 * `prisma.$transaction(async tx => ...)` instead of `tx`) uses a second connection. Real Postgres serves it in parallel.
 * PGlite has one session, so the query would wait for the transaction, which in turn waits for the query.
 *
 * This module holds the per-connection side: which statements may borrow, which transactions are lent, and the savepoint
 * that keeps a failing borrower from breaking the owner's transaction. `DatabaseLock` decides when a waiter may borrow.
 */

export const BORROW_SAVEPOINT = 'pglite_borrow'

/** Transactions of these are never lent: a person or a dump holds them open on purpose. */
const NO_LEND_APPLICATION_REGEX = /^(?:psql|pg_dump|pg_restore)/

/**
 * `metadata`: one message that runs nothing (Parse, Describe or Close of a statement); always rolled back to the savepoint.
 * `statement`: one batch of a client without an own transaction, ends at its ReadyForQuery.
 * `transaction`: started by the borrower's own `BEGIN`, ends at its `COMMIT` or `ROLLBACK` (Prisma 6 engine with
 * `pgbouncer=true` wraps every query in one).
 */
export type LoanKind = 'metadata' | 'statement' | 'transaction'

const MAX_LOGGED_BORROWS = 500

export interface TransactionSharingDeps {
  logger: Logger
}

/** Shared by all connections of one server: creates the per-connection state and deduplicates borrow logs. */
export class TransactionSharing {
  private readonly logger: Logger
  /** Borrow pairs (waiting statement + transaction statement) already logged. */
  private readonly loggedBorrows = new Set<string>()

  constructor(deps: TransactionSharingDeps) {
    this.logger = deps.logger
  }

  forConnection(connection: LockOwner) {
    return new ConnectionSharing(connection, this)
  }

  logBorrowOnce(borrower: LockOwner, owner: LockOwner) {
    const key = `${borrower.lastSql}\n${owner.lastSql}`
    if (this.loggedBorrows.has(key) || this.loggedBorrows.size >= MAX_LOGGED_BORROWS) {
      return
    }
    this.loggedBorrows.add(key)
    this.logger.warn(`[#${borrower.id}] ran inside the open transaction of [#${owner.id}], which seemed to wait for it. `
      + 'Real Postgres runs this on a second connection outside the transaction. The app likely queries through a second '
      + 'client inside a transaction (e.g. the global Prisma client instead of `tx`).\n'
      + `  statement: ${borrower.loggedSql ?? borrower.lastSql}\n  transaction was at: ${owner.loggedSql ?? owner.lastSql}`)
  }

  logLeaveFailed(connection: LockOwner, error: unknown) {
    this.logger.error(`[#${connection.id}] leaving borrowed transaction failed:`, error)
  }
}

/** Borrowing and lending state of one connection. */
export class ConnectionSharing {
  private readonly connection: LockOwner
  private readonly shared: TransactionSharing
  private applicationName = ''
  private currentTransactionLendable = true
  private loan: LoanKind | null = null
  /** Owner of a transaction loan that is not logged yet: logged at the borrower's first real statement. */
  private unloggedLoanOwner: LockOwner | null = null
  private readonly prepared = new Map<string, BorrowSql>()
  private readonly portals = new Map<string, BorrowSql>()

  constructor(connection: LockOwner, shared: TransactionSharing) {
    this.connection = connection
    this.shared = shared
  }

  /** Currently running inside another connection's open transaction. */
  get isBorrowing() {
    return this.loan !== null
  }

  get inTransactionLoan() {
    return this.loan === 'transaction'
  }

  get inMetadataLoan() {
    return this.loan === 'metadata'
  }

  /** Other connections may run inside the current transaction of this connection. */
  get lendsTransaction() {
    return this.currentTransactionLendable
  }

  setApplicationName(applicationName: string) {
    this.applicationName = applicationName
    this.transactionEnded()
  }

  noteStatement(sql: string, classification = classifyBorrowSql(sql)) {
    if (!classification.canLend) {
      this.currentTransactionLendable = false
    }
    if (this.unloggedLoanOwner && classification.control !== 'begin' && !classification.deallocateAll) {
      this.logLoan()
    }
  }

  noteExecute(portal: string) {
    if (this.portals.get(portal)?.canLend !== true) {
      this.currentTransactionLendable = false
    }
  }

  forgetUnnamed() {
    this.prepared.delete('')
    this.portals.delete('')
  }

  deallocateAll() {
    this.prepared.clear()
  }

  transactionEnded() {
    this.currentTransactionLendable = !NO_LEND_APPLICATION_REGEX.test(this.applicationName)
    this.portals.clear()
  }

  /** Whether this message can run inside another connection's transaction. */
  mayBorrow(msg: FrontendMessage, sql?: BorrowSql) {
    switch (msg.type) {
      case FrontendMessageType.Query: {
        const { control, deallocateAll, canBorrow } = sql ?? classifyBorrowSql(msg.sql)
        if (this.loan === 'transaction') {
          if (deallocateAll || control === 'commit' || control === 'rollback') {
            return true
          }
        }
        else if (this.loan === null && control === 'begin') {
          return true
        }
        return canBorrow
      }
      case FrontendMessageType.Parse:
        return (sql ?? classifyBorrowSql(msg.sql)).canBorrow
      case FrontendMessageType.Bind:
        return this.prepared.get(msg.statement)?.canBorrow === true
      case FrontendMessageType.Describe:
      case FrontendMessageType.Close:
        return msg.name !== '' || (msg.target === TARGET_STATEMENT
          ? this.prepared.has('')
          : this.portals.has(''))
      case FrontendMessageType.Execute:
        return this.portals.get(msg.portal)?.canBorrow === true
      case FrontendMessageType.Flush:
      case FrontendMessageType.Sync:
        return true
      case FrontendMessageType.Terminate:
      case FrontendMessageType.CopyDone:
      case FrontendMessageType.CopyFail:
      case FrontendMessageType.FunctionCall:
      case OTHER_MESSAGE_TYPE:
        return false
    }
  }

  /** Only confirmed Parse and Bind results can authorize later executions. */
  observeMessage(msg: FrontendMessage, response: Uint8Array, sql?: BorrowSql) {
    switch (msg.type) {
      case FrontendMessageType.Query:
        this.forgetUnnamed()
        break
      case FrontendMessageType.Parse:
        if (hasBackendMessage(response, BackendMessageType.ParseComplete)) {
          this.prepared.set(msg.statement, sql ?? classifyBorrowSql(msg.sql))
        }
        else {
          this.prepared.delete(msg.statement)
        }
        break
      case FrontendMessageType.Bind: {
        const statement = this.prepared.get(msg.statement)
        const completed = hasBackendMessage(response, BackendMessageType.BindComplete)
        if (statement !== undefined && completed) {
          this.portals.set(msg.portal, statement)
        }
        else if (completed || msg.portal !== '') {
          this.portals.delete(msg.portal)
        }
        break
      }
      case FrontendMessageType.Close:
        if (hasBackendMessage(response, BackendMessageType.CloseComplete)) {
          (msg.target === TARGET_STATEMENT
            ? this.prepared
            : this.portals).delete(msg.name)
        }
        break
    }
  }

  /**
   * Call after the lock granted `borrowed`. Returns `false` if the owner's transaction cannot take a savepoint
   * (e.g. it failed meanwhile): the connection then has to wait for the lock like everyone else.
   */
  async begin(db: Database, kind: LoanKind = 'statement') {
    this.loan = kind
    if (readFinalStatus(await db.query(`SAVEPOINT ${BORROW_SAVEPOINT}`)) === TransactionStatus.InTransaction) {
      const owner = db.lock.owner
      if (owner && kind === 'statement') {
        this.shared.logBorrowOnce(this.connection, owner)
      }
      else if (owner && kind === 'transaction') {
        // The borrower's `BEGIN` says nothing about the app code: wait for its first real statement.
        this.unloggedLoanOwner = owner
      }
      return true
    }
    this.loan = null
    db.lock.endBorrow(this.connection)
    return false
  }

  /** Hands the session back to the owner of the transaction. `rollback` undoes this connection's statements first. */
  async end(db: Database, options: { rollback: boolean, closePortals?: () => Promise<void> }) {
    try {
      if (options.rollback) {
        // Finish a half-sent extended-protocol batch first.
        await db.exec(sync())
        await db.query(`ROLLBACK TO SAVEPOINT ${BORROW_SAVEPOINT}`)
      }
      await db.query(`RELEASE SAVEPOINT ${BORROW_SAVEPOINT}`)
      await options.closePortals?.()
    }
    catch (error) {
      this.shared.logLeaveFailed(this.connection, error)
    }
    if (this.unloggedLoanOwner) {
      this.logLoan()
    }
    this.loan = null
    db.lock.endBorrow(this.connection)
  }

  private logLoan() {
    const owner = this.unloggedLoanOwner
    this.unloggedLoanOwner = null
    if (owner) {
      this.shared.logBorrowOnce(this.connection, owner)
    }
  }
}
