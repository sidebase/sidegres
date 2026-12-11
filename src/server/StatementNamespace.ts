import type { Database } from '../database/index.ts'
import type { FrontendMessage } from '../protocol/index.ts'
import { Buffer } from 'node:buffer'
import { BackendMessageType, closeStatement, cstr, FrontendMessageType, hasBackendMessage, message, OTHER_MESSAGE_TYPE, sync, TARGET_STATEMENT } from '../protocol/index.ts'

const TARGET_PORTAL = 'P'

function closePortal(name: string) {
  return message(FrontendMessageType.Close, Buffer.from(TARGET_PORTAL), cstr(name))
}

/**
 * Prepared statements survive Sync, so even the unnamed statement needs a client-specific name.
 * An unnamed portal needs one only when borrowing permits two clients inside the same transaction.
 */
export class StatementNamespace {
  private readonly prefix: string
  private readonly unnamedStatementClose: Buffer
  private readonly unnamedPortals: readonly [string, string]
  private readonly statements = new Set<string>()
  private readonly portals = new Set<string>()
  /** SQL of each prepared statement, by the client's name. */
  private readonly statementSql = new Map<string, string>()
  /** SQL of the statement each portal was bound from, by the client's portal name: kept when the statement goes. */
  private readonly portalSqls = new Map<string, string>()
  private activeUnnamedPortal: 0 | 1 = 0

  constructor(connectionId: number) {
    this.prefix = `c${connectionId}_`
    this.unnamedStatementClose = closeStatement(this.prefix)
    this.unnamedPortals = [`u${connectionId}_0`, `u${connectionId}_1`]
  }

  async exec(db: Database, msg: FrontendMessage) {
    const borrowingEnabled = db.lock.borrowingEnabled
    const unnamedPortal = this.unnamedPortals[this.activeUnnamedPortal]
    if (msg.type === FrontendMessageType.Query && (this.statements.has(this.prefix) || this.portals.has(unnamedPortal))) {
      await this.clearUnnamed(db)
    }
    else if (msg.type === FrontendMessageType.Parse && msg.statement === '' && this.statements.has(this.prefix)) {
      await this.closeTracked(db, this.statements, this.prefix, this.unnamedStatementClose)
    }
    else if (borrowingEnabled && msg.type === FrontendMessageType.Bind && msg.portal === '' && this.portals.has(unnamedPortal)) {
      const next = this.activeUnnamedPortal === 0
        ? 1
        : 0
      const replacement = this.unnamedPortals[next]
      const response = await db.exec(this.rewrite(msg, borrowingEnabled, replacement))
      // A rejected Bind can leave the previous portal usable after savepoint recovery.
      if (hasBackendMessage(response, BackendMessageType.BindComplete)) {
        this.bound(msg.portal, msg.statement)
        this.activeUnnamedPortal = next
        this.portals.add(replacement)
        await this.closeTracked(db, this.portals, unnamedPortal, closePortal(unnamedPortal))
      }
      return response
    }

    const response = await db.exec(this.rewrite(msg, borrowingEnabled))
    this.observe(msg, response, borrowingEnabled)
    return response
  }

  async clearUnnamed(db: Database) {
    if (this.statements.has(this.prefix)) {
      await this.closeTracked(db, this.statements, this.prefix, this.unnamedStatementClose)
    }
    const portal = this.unnamedPortals[this.activeUnnamedPortal]
    if (this.portals.has(portal)) {
      await this.closeTracked(db, this.portals, portal, closePortal(portal))
    }
  }

  private async closeTracked(db: Database, names: Set<string>, name: string, packet: Buffer) {
    const response = await db.exec(packet)
    if (hasBackendMessage(response, BackendMessageType.CloseComplete)) {
      names.delete(name)
    }
  }

  private prefixed(name: string) {
    return `${this.prefix}${name}`
  }

  private portalName(name: string, borrowingEnabled: boolean) {
    if (name !== '') {
      return this.prefixed(name)
    }
    return borrowingEnabled
      ? this.unnamedPortals[this.activeUnnamedPortal]
      : name
  }

  /** Returns the message with its statement and portal names prefixed. */
  private rewrite(msg: FrontendMessage, borrowingEnabled: boolean, bindPortal?: string): Buffer {
    switch (msg.type) {
      case FrontendMessageType.Parse:
        return message(msg.type, cstr(this.prefixed(msg.statement)), msg.rest)
      case FrontendMessageType.Bind:
        return message(msg.type, cstr(bindPortal ?? this.portalName(msg.portal, borrowingEnabled)), cstr(this.prefixed(msg.statement)), msg.rest)
      case FrontendMessageType.Describe:
      case FrontendMessageType.Close: {
        if (msg.name === '' && msg.target !== TARGET_STATEMENT && !borrowingEnabled) {
          return msg.raw
        }
        const name = msg.target === TARGET_STATEMENT
          ? this.prefixed(msg.name)
          : this.portalName(msg.name, borrowingEnabled)
        return message(msg.type, Buffer.from(msg.target, 'latin1'), cstr(name), msg.rest)
      }
      case FrontendMessageType.Execute:
        if (msg.portal === '' && !borrowingEnabled) {
          return msg.raw
        }
        return message(msg.type, cstr(this.portalName(msg.portal, borrowingEnabled)), msg.rest)
      case FrontendMessageType.Query:
      case FrontendMessageType.Flush:
      case FrontendMessageType.Sync:
      case FrontendMessageType.Terminate:
      case FrontendMessageType.CopyDone:
      case FrontendMessageType.CopyFail:
      case FrontendMessageType.FunctionCall:
      case OTHER_MESSAGE_TYPE:
        // Carry no statement or portal name.
        return msg.raw
    }
  }

  /** The SQL of the statement `portal` (the client's name) was bound from. */
  portalSql(portal: string) {
    return this.portalSqls.get(portal)
  }

  private bound(portal: string, statement: string) {
    const sql = this.statementSql.get(statement)
    if (sql === undefined)
      this.portalSqls.delete(portal)
    else
      this.portalSqls.set(portal, sql)
  }

  private observe(msg: FrontendMessage, response: Buffer, borrowingEnabled: boolean) {
    if (msg.type === FrontendMessageType.Query) {
      // Clears the unnamed statement and portal.
      this.statementSql.delete('')
      this.portalSqls.delete('')
    }
    else if (msg.type === FrontendMessageType.Parse && hasBackendMessage(response, BackendMessageType.ParseComplete)) {
      this.statements.add(this.prefixed(msg.statement))
      this.statementSql.set(msg.statement, msg.sql)
    }
    else if (msg.type === FrontendMessageType.Bind && hasBackendMessage(response, BackendMessageType.BindComplete)) {
      this.bound(msg.portal, msg.statement)
      if (borrowingEnabled) {
        this.portals.add(this.portalName(msg.portal, borrowingEnabled))
      }
    }
    else if (msg.type === FrontendMessageType.Close && hasBackendMessage(response, BackendMessageType.CloseComplete)) {
      if (msg.target === TARGET_STATEMENT) {
        this.statements.delete(this.prefixed(msg.name))
        this.statementSql.delete(msg.name)
      }
      else {
        this.portals.delete(this.portalName(msg.name, borrowingEnabled))
        this.portalSqls.delete(msg.name)
      }
    }
  }

  transactionEnded() {
    this.portals.clear()
    this.portalSqls.clear()
  }

  /** A loan ending leaves the physical transaction open. Retire this client's portals before handing it back. */
  async closePortals(db: Database) {
    for (const name of this.portals) {
      await db.exec(closePortal(name))
    }
    if (this.portals.size > 0) {
      await db.exec(sync())
    }
    this.portals.clear()
  }

  /** Deallocates only this connection's prepared statements. Caller must hold the lock. */
  async deallocateAll(db: Database) {
    for (const name of this.statements) {
      await db.exec(closeStatement(name))
    }
    if (this.statements.size > 0) {
      await db.exec(sync())
    }
    this.statements.clear()
    this.statementSql.clear()
  }
}
