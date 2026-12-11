import type { LockOwner, PGliteInstance } from '../../../src/database/index.ts'
import type { TransferProgress } from '../../../src/transfer/index.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { createPGlite, Database } from '../../../src/database/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { countRows, countTables, TransferService, withTempInstance } from '../../../src/transfer/index.ts'

const opened: Database[] = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map(database => database.close()))
})

async function open(instance?: PGliteInstance) {
  const database = new Database(instance ?? await createPGlite(), {
    options: { borrowAfterMs: 0, backgroundTasks: false },
    logger: silentLogger,
  })
  opened.push(database)
  return database
}

async function service(database?: Database) {
  const db = database ?? await open()
  return new TransferService({
    database: db,
    home: { homeDir: '/unused', dataDir: 'memory://' },
    logger: silentLogger,
    options: { extensions: [], synchronousCommit: false },
  })
}

function gate() {
  const { promise, resolve } = Promise.withResolvers<void>()
  return {
    promise,
    open: () => resolve(),
  }
}

describe('transferService', () => {
  it('refuses relative home and data paths, which would land in the working directory', async () => {
    const database = await open()
    const deps = {
      database,
      logger: silentLogger,
      options: { extensions: [], synchronousCommit: false },
    }
    // `${dataDir}.sidegres` with dataDir `memory://` is the relative path `memory://.sidegres`.
    expect(() => new TransferService({
      ...deps,
      home: { homeDir: 'memory://.sidegres', dataDir: 'memory://' },
    }))
      .toThrow(expect.objectContaining({ code: 'INTERNAL_ERROR' }))
    expect(() => new TransferService({
      ...deps,
      home: { homeDir: '/abs/home', dataDir: 'data' },
    }))
      .toThrow(expect.objectContaining({ code: 'INTERNAL_ERROR' }))
    expect(() => new TransferService({
      ...deps,
      home: { homeDir: 'rel/home', dataDir: '/abs/data' },
    }))
      .toThrow(expect.objectContaining({ code: 'INTERNAL_ERROR' }))
    expect(() => new TransferService({
      ...deps,
      home: { homeDir: '/abs/home', dataDir: 'memory://' },
    })).not.toThrow()
  })

  it('works offline and holds the lock as internal owner transfer', async () => {
    const database = await open()
    const transfer = await service(database)
    const owner = await transfer.run('test', {}, async () => database.lock.owner?.kind)
    expect(owner).toBe('transfer')
    expect(database.lock.owner).toBeNull()
  })

  it('throws BUSY for a second operation while one runs', async () => {
    const transfer = await service()
    const release = gate()
    const first = transfer.run('first', {}, () => release.promise)
    await expect(transfer.run('second', {}, async () => {})).rejects.toMatchObject({
      code: 'BUSY',
      details: { running: 'first' },
    })
    release.open()
    await first
    await expect(transfer.run('third', {}, async () => 'ok')).resolves.toBe('ok')
  })

  it('frees the service after a failed operation', async () => {
    const transfer = await service()
    await expect(transfer.run('fails', {}, async () => {
      throw new Error('boom')
    })).rejects.toThrow('boom')
    expect(transfer.busy).toBe(false)
    await expect(transfer.run('next', {}, async () => 1)).resolves.toBe(1)
  })

  it('reports progress through onProgress', async () => {
    const transfer = await service()
    const events: TransferProgress[] = []
    await transfer.run('test', {
      onProgress: event => events.push(event),
    }, async (context) => {
      context.progress('counting')
      context.progress('copying', 1, 2)
    })
    expect(events).toEqual([
      { phase: 'counting' },
      { phase: 'copying', done: 1, total: 2 },
    ])
  })

  it('waits for the lock held by a connection', async () => {
    const database = await open()
    const transfer = await service(database)
    const connection: LockOwner = { id: 1, kind: 'connection', lastSql: 'SELECT 1' }
    await database.lock.acquire(connection)
    let ran = false
    const events: TransferProgress[] = []
    const running = transfer.run('test', {
      onProgress: event => events.push(event),
    }, async () => {
      ran = true
    })
    await Promise.resolve()
    expect(ran).toBe(false)
    expect(database.lock.status().waiting).toBe(0)
    database.lock.release(connection)
    await running
    expect(ran).toBe(true)
    expect(events).toEqual([
      { phase: 'wait' },
    ])
  })

  it('cancels an operation whose client went away while it waits for the lock, not once it held the lock', async () => {
    const database = await open()
    const transfer = await service(database)
    const connection: LockOwner = { id: 1, kind: 'connection', lastSql: 'BEGIN' }
    await database.lock.acquire(connection)
    const queued = new AbortController()
    let ran = false
    const waiting = transfer.run('export', { lockWaitSignal: queued.signal }, async () => {
      ran = true
    })
    await Promise.resolve()
    queued.abort()
    await expect(waiting).rejects.toMatchObject({
      code: 'ABORTED',
      message: expect.stringContaining('client went away'),
    })
    expect(transfer.busy).toBe(false)
    expect(database.lock.status().waiting).toBe(0)
    database.lock.release(connection)
    expect(ran).toBe(false)

    const started = new AbortController()
    const steps: string[] = []
    await transfer.runScoped('import', { lockWaitSignal: started.signal }, async (_context, withLock) => {
      await withLock(async () => {
        steps.push('first')
      })
      started.abort()
      await withLock(async () => {
        steps.push('second')
      })
    })
    expect(steps).toEqual(['first', 'second'])
  })

  it('refuses a transfer started from the waiting progress callback', async () => {
    const database = await open()
    const transfer = await service(database)
    const connection: LockOwner = { id: 1, kind: 'connection', lastSql: 'BEGIN' }
    await database.lock.acquire(connection)
    const reentered = Promise.withResolvers<unknown>()
    const first = transfer.run('first', {
      onProgress() {
        void transfer.run('second', {}, async () => 'accepted').then(reentered.resolve, reentered.resolve)
      },
    }, async () => {})
    await Promise.resolve()
    database.lock.release(connection)

    await first
    await expect(reentered.promise).resolves.toMatchObject({
      code: 'BUSY',
      details: { running: 'first' },
    })
  })

  it('runs a background step only when idle; an operation aborts it instead of failing with BUSY', async () => {
    const database = await open()
    const transfer = await service(database)
    const entered = Promise.withResolvers<void>()
    const background = transfer.runBackground(async (context) => {
      entered.resolve()
      await new Promise((resolve) => {
        context.signal.addEventListener('abort', resolve, { once: true })
      })
      context.checkAborted()
    })
    expect(background).not.toBeNull()
    expect(transfer.busy).toBe(false)
    await entered.promise
    expect(transfer.runBackground(async () => {})).toBeNull()
    expect(await transfer.run('foreground', {}, async () => 'ran')).toBe('ran')
    await expect(background).rejects.toMatchObject({ code: 'ABORTED' })
    const running = transfer.run('busy', {}, async () => {})
    expect(transfer.runBackground(async () => {})).toBeNull()
    await running
  })

  it('holds the slot while it aborts the background step: an abort listener cannot start a second operation', async () => {
    const database = await open()
    const transfer = await service(database)
    const entered = Promise.withResolvers<void>()
    let reentrant: Promise<string> | null = null
    const background = transfer.runBackground(async (context) => {
      context.signal.addEventListener('abort', () => {
        reentrant = transfer.run('reentrant', {}, async () => 'reentrant')
      }, { once: true })
      entered.resolve()
      await new Promise((resolve) => {
        context.signal.addEventListener('abort', resolve, { once: true })
      })
      context.checkAborted()
    })
    await entered.promise
    expect(await transfer.run('foreground', {}, async () => 'ran')).toBe('ran')
    await expect(background).rejects.toMatchObject({ code: 'ABORTED' })
    expect(reentrant).not.toBeNull()
    await expect(reentrant).rejects.toMatchObject({
      code: 'BUSY',
      details: { running: 'foreground' },
    })
  })

  it('does not report waiting behind a WAL flush', async () => {
    const database = await open()
    const transfer = await service(database)
    const flusher: LockOwner = { id: 0, kind: 'wal-flush', lastSql: 'wal-flush' }
    await database.lock.acquire(flusher)
    const events: TransferProgress[] = []
    const running = transfer.run('test', {
      onProgress: event => events.push(event),
    }, async () => {})
    database.lock.release(flusher)
    await running
    expect(events).toEqual([])
  })

  it('aborts on the caller signal and on close', async () => {
    const transfer = await service()
    const controller = new AbortController()
    controller.abort()
    await expect(transfer.run('test', { signal: controller.signal }, async () => {})).rejects.toMatchObject({ code: 'ABORTED' })

    const release = gate()
    const running = transfer.run('long', {}, async (context) => {
      await release.promise
      context.checkAborted()
    })
    const closing = transfer.close()
    release.open()
    await expect(running).rejects.toMatchObject({ code: 'ABORTED' })
    await closing
    await expect(transfer.run('after', {}, async () => {})).rejects.toMatchObject({ code: 'ABORTED' })
  })

  it('an uncancellable context ignores the caller abort and close; close waits for it', async () => {
    const transfer = await service()
    const controller = new AbortController()
    const release = gate()
    const entered = gate()
    const events: string[] = []
    const running = transfer.run('long', { signal: controller.signal }, async (context) => {
      const committed = transfer.uncancellable(context)
      controller.abort()
      expect(context.signal.aborted).toBe(true)
      expect(committed.signal.aborted).toBe(false)
      committed.checkAborted()
      entered.open()
      await release.promise
      expect(committed.signal.aborted).toBe(false)
      committed.checkAborted()
      events.push('finished')
      return 'done'
    })
    await entered.promise
    const closing = transfer.close().then(() => events.push('closed'))
    release.open()
    await expect(running).resolves.toBe('done')
    await closing
    expect(events).toEqual(['finished', 'closed'])
  })

  it('refuses capture stop without an active capture', async () => {
    const transfer = await service()
    await expect(transfer.captureStop()).rejects.toMatchObject({ code: 'CAPTURE_NOT_ACTIVE' })
  })
})

describe('database instance access', () => {
  it('gives the raw instance only to a transfer owner', async () => {
    const database = await open()
    await expect(database.withInstance(async () => {})).rejects.toMatchObject({ code: 'INTERNAL_ERROR' })
    const transfer = await service(database)
    const value = await transfer.run('test', {}, () => database.withInstance(async (pglite) => {
      const { rows } = await pglite.query<{ v: number }>('SELECT 1 AS v')
      return rows[0]?.v
    }))
    expect(value).toBe(1)
  })

  it('replaces the instance in the same object', async () => {
    const first = await createPGlite()
    const database = await open(first)
    const transfer = await service(database)
    await transfer.run('test', {}, () => database.withInstance(pglite => pglite.exec('CREATE TABLE old_table (id int)')))
    const second = await createPGlite()
    await transfer.run('swap', {}, () => database.replaceInstance(async () => second))
    expect(first.pglite.closed).toBe(true)
    const tables = await transfer.run('count', {}, () => database.withInstance(pglite => countTables(pglite)))
    expect(tables).toBe(0)
    await database.close()
    expect(second.pglite.closed).toBe(true)
  })

  it('has no instance after a failed open until a later replace succeeds', async () => {
    const database = await open()
    const transfer = await service(database)
    await expect(transfer.run('swap', {}, () => database.replaceInstance(async () => {
      throw new Error('open failed')
    }))).rejects.toThrow('open failed')
    await expect(database.query('SELECT 1')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' })
    await transfer.run('swap', {}, () => database.replaceInstance(() => createPGlite()))
    await expect(database.query('SELECT 1')).resolves.toBeDefined()
  })
})

describe('withTempInstance', () => {
  it('closes the instance after success and after a throw', async () => {
    const kept: PGliteInstance[] = []
    await withTempInstance({}, async (instance) => {
      kept.push(instance)
    })
    await expect(withTempInstance({ dataDir: 'memory://' }, async (instance) => {
      kept.push(instance)
      throw new Error('inside')
    })).rejects.toThrow('inside')
    expect(kept.map(instance => instance.pglite.closed)).toEqual([true, true])
  })
})

describe('counts', () => {
  it('counts base tables and rows of user schemas only', async () => {
    await withTempInstance({}, async ({ pglite }) => {
      await pglite.exec(`
        CREATE TABLE a (id int); INSERT INTO a VALUES (1), (2);
        CREATE SCHEMA "Other"; CREATE TABLE "Other"."b c" (id int); INSERT INTO "Other"."b c" VALUES (3);
        CREATE VIEW v AS SELECT * FROM a;
        CREATE SCHEMA pg_hidden_like; CREATE TABLE pg_hidden_like.t (id int); INSERT INTO pg_hidden_like.t VALUES (4);
      `)
      expect(await countTables(pglite)).toBe(2)
      expect(await countRows(pglite)).toBe(3)
    })
  })
})
