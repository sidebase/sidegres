import type { Buffer } from 'node:buffer'
import type { TransactionStatusCode } from '../protocol/index.ts'

export interface ConnectionInfo {
  id: number
  applicationName: string
  database: 'main' | 'shadow'
  transactionStatus: TransactionStatusCode
  /** Epoch ms. */
  connectedAt: number
  lastSql: string
  isBorrowing: boolean
}

/** What the registry needs from a connection. */
export interface RegisteredConnection {
  readonly id: number
  info: () => ConnectionInfo
  terminate: (sqlState: string, message: string) => Promise<void>
  /** Its session state is gone with the replaced instance: cleanup must not touch the database. */
  abandonSession: () => void
  /** A CancelRequest named this connection; it checks `secretKey`. */
  cancel: (secretKey: Buffer) => void
}

export const ADMIN_SHUTDOWN_SQLSTATE = '57P01'
const ADMIN_SHUTDOWN_MESSAGE = 'terminating connection due to administrator command'

/** The open connections of one server; also hands out connection ids (counter from 1). */
export class ConnectionRegistry {
  private readonly connections = new Set<RegisteredConnection>()
  /** Past their startup packet: these count toward `maxConnections`. */
  private readonly started = new Set<RegisteredConnection>()
  private lastId = 0

  nextId() {
    this.lastId += 1
    return this.lastId
  }

  add(connection: RegisteredConnection) {
    this.connections.add(connection)
  }

  markStarted(connection: RegisteredConnection) {
    if (this.connections.has(connection)) {
      this.started.add(connection)
    }
  }

  remove(connection: RegisteredConnection) {
    this.connections.delete(connection)
    this.started.delete(connection)
  }

  /** Every open socket, also those still before their startup packet. */
  get size() {
    return this.connections.size
  }

  /** Hands a CancelRequest to the connection with this id, if any. */
  cancel(processId: number, secretKey: Buffer) {
    for (const connection of this.connections) {
      if (connection.id === processId)
        connection.cancel(secretKey)
    }
  }

  get startedCount() {
    return this.started.size
  }

  get pendingCount() {
    return this.connections.size - this.started.size
  }

  list(): ConnectionInfo[] {
    return [...this.connections].map(connection => connection.info())
  }

  /**
   * Data swap, called while the transfer holds the lock: FATAL to every main-database connection, without waiting for their
   * cleanup (it needs the lock). Their session state lives in the instance being replaced, so cleanup skips the database.
   * Shadow-database connections stay open: they do not use the main data. Returns how many were closed.
   */
  terminateForSwap(sqlState: string = ADMIN_SHUTDOWN_SQLSTATE, message: string = ADMIN_SHUTDOWN_MESSAGE, onError?: (error: unknown) => void) {
    let count = 0
    for (const connection of this.connections) {
      if (connection.info().database !== 'main') {
        continue
      }
      connection.abandonSession()
      connection.terminate(sqlState, message).catch((error: unknown) => onError?.(error))
      count += 1
    }
    return count
  }

  /** Sends a FATAL ErrorResponse to every connection, closes them and waits for their cleanup. */
  async closeAll(sqlState: string = ADMIN_SHUTDOWN_SQLSTATE, message: string = ADMIN_SHUTDOWN_MESSAGE) {
    await Promise.all([...this.connections].map(connection => connection.terminate(sqlState, message)))
  }
}
