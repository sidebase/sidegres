import type { PGlite, Transaction } from '@electric-sql/pglite'
import type { TableChanges } from '../types.ts'
import type { DeltaPlan, PrimaryKeyTableDelta, RowValues, TableDelta, WholeRowTableDelta } from './compare.ts'
import type { ForeignKeyEdge, SelfReference, TableGroup } from './order.ts'
import { z } from 'zod'
import { PG_MAJOR } from '../../database/index.ts'
import { SidegresError } from '../../errors.ts'
import { TOOL_VERSION } from '../../version.ts'
import { writeAtomically } from '../files.ts'
import { userSchemaFilter } from './fingerprint.ts'
import { qualified, quoteIdent } from './identifiers.ts'
import { orderSelfReferencingRows, orderTables, readForeignKeys } from './order.ts'
import { KEY_BATCH, literalsExpression, OUTPUT_SETTINGS, selectByPrimaryKey, valuesExpression, withOutputSettings } from './rows.ts'

export const DELTA_HEADER = '-- sidegres delta v1'

export interface DeltaHeader {
  /** Shown after `-- baseline: `, e.g. `@capture 2026-11-27T10:00:00.000Z`. */
  baseline: string
  /** ISO timestamp, from the caller's clock. */
  createdAt: string
}

export interface RenderDeltaOptions {
  plan: DeltaPlan
  /** The database the plan was compared against, still under the transfer lock. */
  current: PGlite
  header: DeltaHeader
  write: (text: string) => Promise<void>
}

export interface DeltaRenderResult {
  changes: TableChanges[]
  /** `DELETE`, `INSERT`, `UPDATE` and `setval` statements written. */
  statementCount: number
}

interface RowItem {
  id: string
  values: RowValues
  statements: string[]
}

interface TableInfo {
  identityAlways: boolean
  /** Columns without a usable `=` (json, xml, geometric), matched by their text form. */
  textCompared: Set<string>
  notNull: Set<string>
}

interface UpdateItem extends RowItem {
  table: string
  before: RowValues
  where: string
}

interface Repointing {
  /** Run before the deletes. */
  early: Set<RowItem>
  /** `SET <fk> = NULL` before the deletes; the final value comes with the normal update. */
  nullOut: RowItem[]
  /** Parent tables whose deletes run without foreign-key checks, with the reason. */
  wrapDeletes: Map<string, string>
}

const TABLE_INFO_SQL = `
SELECT n.nspname AS schema, c.relname AS table,
  coalesce(bool_or(a.attidentity = 'a'), false) AS identity_always,
  coalesce(json_agg(a.attname) FILTER (WHERE EXISTS (
    SELECT 1 FROM pg_type x
    WHERE x.oid IN (coalesce(nullif(ty.typbasetype, 0), ty.oid), ty.typelem)
      AND (x.typcategory = 'G' OR x.oid IN ('json'::regtype, 'xml'::regtype))
  )), '[]') AS text_compared,
  coalesce(json_agg(a.attname) FILTER (WHERE a.attnotnull), '[]') AS not_null
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
JOIN pg_type ty ON ty.oid = a.atttypid
WHERE c.relkind = 'r' AND ${userSchemaFilter()}
GROUP BY n.nspname, c.relname`

const tableInfoRow = z.object({
  schema: z.string(),
  table: z.string(),
  identity_always: z.boolean(),
  text_compared: z.array(z.string()),
  not_null: z.array(z.string()),
})
const literalRow = z.object({
  i: z.number(),
  l: z.string(),
})
const textMap = z.record(z.string(), z.string().nullable())
const literalMap = z.record(z.string(), z.string())
const currentRow = z.object({
  k: z.string(),
  v: textMap,
  l: literalMap,
})
const SEQUENCE_VALUE = /^-?\d+$/
const FLUSH_CHARS = 64 * 1024

function headerText(text: string) {
  return text.replaceAll(/[\r\n]+/g, ' ')
}

function tableName(delta: TableDelta) {
  return `${delta.schema}.${delta.table}`
}

/** `format('%L')` of each text value (or `NULL`), rendered by Postgres. */
async function renderLiterals(tx: Transaction, texts: ReadonlyArray<string | null>) {
  const result: string[] = []
  for (let start = 0; start < texts.length; start += KEY_BATCH) {
    const batch = texts.slice(start, start + KEY_BATCH)
    const { rows } = await tx.query<unknown>(
      `SELECT i::int AS i, format('%L', v) AS l FROM unnest($1::text[]) WITH ORDINALITY AS u(v, i)`,
      [batch],
    )
    const literals = batch.map(() => 'NULL')
    for (const row of rows) {
      const parsed = literalRow.parse(row)
      literals[parsed.i - 1] = parsed.l
    }
    result.push(...literals)
  }
  return result
}

/** Literals for `columns` of every row, in row order. */
async function literalsOf(tx: Transaction, rows: readonly RowValues[], columns: readonly string[]) {
  const flat = await renderLiterals(tx, rows.flatMap(values => columns.map(column => values[column] ?? null)))
  return rows.map((_, index) => {
    const literals: Record<string, string> = {}
    columns.forEach((column, position) => {
      literals[column] = flat[index * columns.length + position] ?? 'NULL'
    })
    return literals
  })
}

function insertStatement(from: string, columns: readonly string[], literals: Record<string, string>, info: TableInfo | undefined) {
  if (columns.length === 0)
    return `INSERT INTO ${from} DEFAULT VALUES;`
  const overriding = info?.identityAlways ? ' OVERRIDING SYSTEM VALUE' : ''
  return `INSERT INTO ${from} (${columns.map(quoteIdent).join(', ')})${overriding} VALUES (${columns.map(column => literals[column] ?? 'NULL').join(', ')});`
}

function keyCondition(primaryKey: readonly string[], literals: Record<string, string>) {
  return primaryKey.map(column => `${quoteIdent(column)} = ${literals[column] ?? 'NULL'}`).join(' AND ')
}

function rowCondition(columns: readonly string[], values: RowValues, literals: Record<string, string>, info: TableInfo | undefined) {
  return columns.map((column) => {
    if (values[column] === null || values[column] === undefined)
      return `${quoteIdent(column)} IS NULL`
    const left = info?.textCompared.has(column)
      ? `${quoteIdent(column)}::text`
      : quoteIdent(column)
    return `${left} = ${literals[column] ?? 'NULL'}`
  }).join(' AND ')
}

function tuple(values: RowValues, columns: readonly string[]) {
  const parts = columns.map(column => values[column] ?? null)
  return parts.includes(null)
    ? null
    : JSON.stringify(parts)
}

class Output {
  statementCount = 0
  private buffer = ''
  private readonly write: (text: string) => Promise<void>

  constructor(write: (text: string) => Promise<void>) {
    this.write = write
  }

  async line(text: string) {
    this.buffer += `${text}\n`
    if (this.buffer.length >= FLUSH_CHARS)
      await this.flush()
  }

  async statements(items: readonly RowItem[]) {
    for (const item of items) {
      for (const statement of item.statements) {
        this.statementCount++
        await this.line(statement)
      }
    }
  }

  async flush() {
    if (this.buffer.length > 0) {
      const text = this.buffer
      this.buffer = ''
      await this.write(text)
    }
  }
}

class DeltaRenderer {
  private readonly tx: Transaction
  private readonly plan: DeltaPlan
  private readonly out: Output
  private readonly tables = new Map<string, TableDelta>()
  private readonly info = new Map<string, TableInfo>()
  private edges: ForeignKeyEdge[] = []

  constructor(tx: Transaction, plan: DeltaPlan, out: Output) {
    this.tx = tx
    this.plan = plan
    this.out = out
    for (const delta of plan.tables)
      this.tables.set(qualified(delta.schema, delta.table), delta)
  }

  async render(): Promise<TableChanges[]> {
    const { rows } = await this.tx.query<unknown>(TABLE_INFO_SQL)
    for (const raw of rows) {
      const row = tableInfoRow.parse(raw)
      this.info.set(qualified(row.schema, row.table), {
        identityAlways: row.identity_always,
        textCompared: new Set(row.text_compared),
        notNull: new Set(row.not_null),
      })
    }
    this.edges = await readForeignKeys(this.tx)
    const order = orderTables([
      ...this.tables.keys(),
    ], this.edges)

    const deletes = await this.deleteItems()
    const inserts = await this.insertItems()
    const updates = await this.updateItems()
    const { early, nullOut, wrapDeletes } = this.repointing(updates, inserts)

    for (const group of order.insert)
      await this.out.statements(group.tables.flatMap(id => (updates.get(id) ?? []).filter(item => early.has(item))))
    await this.out.statements(nullOut)
    for (const group of order.delete)
      await this.group(group, deletes, 'delete', wrapDeletes)
    for (const group of order.insert)
      await this.group(group, inserts, 'insert', new Map())
    for (const group of order.insert)
      await this.out.statements(group.tables.flatMap(id => (updates.get(id) ?? []).filter(item => !early.has(item))))
    await this.sequences()

    return this.plan.tables.map((delta) => {
      const id = qualified(delta.schema, delta.table)
      const count = (items: readonly RowItem[] | undefined) => (items ?? []).reduce((sum, item) => sum + item.statements.length, 0)
      return {
        table: tableName(delta),
        inserted: count(inserts.get(id)),
        updated: count(updates.get(id)),
        deleted: count(deletes.get(id)),
      }
    })
  }

  private async deleteItems() {
    const result = new Map<string, RowItem[]>()
    for (const [id, delta] of this.tables) {
      if (delta.kind === 'primaryKey') {
        const primaryKey = delta.primaryKey.map(column => column.name)
        const literals = await literalsOf(this.tx, delta.deleted.map(row => row.before), primaryKey)
        result.set(id, delta.deleted.map((row, index) => ({
          id: row.key,
          values: row.before,
          statements: [`DELETE FROM ONLY ${id} WHERE ${keyCondition(primaryKey, literals[index] ?? {})};`],
        })))
      }
      else {
        result.set(id, await this.wholeRowItems(id, delta, delta.deleted, (values, literals) =>
          `DELETE FROM ONLY ${id} WHERE ctid = (SELECT ctid FROM ONLY ${id}${delta.columns.length > 0
            ? ` WHERE ${rowCondition(delta.columns, values, literals, this.info.get(id))}`
            : ''} LIMIT 1);`))
      }
    }
    return result
  }

  private async insertItems() {
    const result = new Map<string, RowItem[]>()
    for (const [id, delta] of this.tables) {
      if (delta.kind === 'primaryKey') {
        const rows = await this.currentRows(id, delta, delta.inserted)
        result.set(id, delta.inserted.map((key) => {
          const row = this.requireRow(rows, key, id)
          return {
            id: key,
            values: row.v,
            statements: [
              insertStatement(id, delta.columns, row.l, this.info.get(id)),
            ],
          }
        }))
      }
      else {
        result.set(id, await this.wholeRowItems(id, delta, delta.inserted, (_, literals) => insertStatement(id, delta.columns, literals, this.info.get(id))))
      }
    }
    return result
  }

  private async updateItems() {
    const result = new Map<string, UpdateItem[]>()
    for (const [id, delta] of this.tables) {
      if (delta.kind !== 'primaryKey')
        continue
      const rows = await this.currentRows(id, delta, delta.updated.map(row => row.key))
      const primaryKey = delta.primaryKey.map(column => column.name)
      const items: UpdateItem[] = []
      for (const { key, before } of delta.updated) {
        const row = this.requireRow(rows, key, id)
        const changed = delta.columns.filter(column => row.v[column] !== before[column])
        if (changed.length === 0)
          continue
        const set = changed.map(column => `${quoteIdent(column)} = ${row.l[column] ?? 'NULL'}`).join(', ')
        const where = keyCondition(primaryKey, row.l)
        items.push({
          id: key,
          table: id,
          values: row.v,
          before,
          where,
          statements: [`UPDATE ONLY ${id} SET ${set} WHERE ${where};`],
        })
      }
      result.set(id, items)
    }
    return result
  }

  /**
   * Updates that move a foreign key away from a row deleted in this delta must run before that delete. When the new target
   * is inserted in this delta (so it does not exist yet), nullable FK columns are set to NULL first instead, and otherwise
   * the parent's deletes run without foreign-key checks.
   */
  private repointing(updates: Map<string, UpdateItem[]>, inserts: Map<string, RowItem[]>): Repointing {
    const tupleSets = new Map<string, Set<string>>()
    const tuplesOf = (rows: readonly RowValues[], parent: string, columns: readonly string[], kind: string) => {
      const key = `${kind}|${parent}|${JSON.stringify(columns)}`
      let set = tupleSets.get(key)
      if (set === undefined) {
        set = new Set(rows.map(values => tuple(values, columns)).filter(value => value !== null))
        tupleSets.set(key, set)
      }
      return set
    }
    const deletedValues = (parent: TableDelta) => parent.kind === 'primaryKey'
      ? parent.deleted.map(row => row.before)
      : parent.deleted.map(row => row.values)

    const moves = new Map<UpdateItem, Array<{ edge: ForeignKeyEdge, toInserted: boolean }>>()
    for (const edge of this.edges) {
      const parent = this.tables.get(edge.parent)
      if (parent === undefined)
        continue
      const deleted = tuplesOf(deletedValues(parent), edge.parent, edge.referencedColumns, 'deleted')
      if (deleted.size === 0)
        continue
      const inserted = tuplesOf((inserts.get(edge.parent) ?? []).map(item => item.values), edge.parent, edge.referencedColumns, 'inserted')
      for (const item of updates.get(edge.child) ?? []) {
        const moved = edge.columns.some(column => item.values[column] !== item.before[column])
        const old = tuple(item.before, edge.columns)
        if (!moved || old === null || !deleted.has(old))
          continue
        const target = tuple(item.values, edge.columns)
        moves.set(item, [
          ...moves.get(item) ?? [],
          { edge, toInserted: target !== null && inserted.has(target) },
        ])
      }
    }

    const result: Repointing = {
      early: new Set(),
      nullOut: [],
      wrapDeletes: new Map(),
    }
    for (const [item, itemMoves] of moves) {
      if (!itemMoves.some(move => move.toInserted)) {
        result.early.add(item)
        continue
      }
      const nullColumns: string[] = []
      for (const { edge, toInserted } of itemMoves) {
        const notNull = this.info.get(edge.child)?.notNull
        if (edge.columns.every(column => !notNull?.has(column))) {
          nullColumns.push(...edge.columns.filter(column => !nullColumns.includes(column)))
          continue
        }
        const reason = toInserted
          ? `rows of ${edge.child} move from deleted to new rows of ${edge.parent} through NOT NULL columns`
          : `rows of ${edge.child} leave deleted rows of ${edge.parent} through NOT NULL columns but are updated after the inserts`
        const reasons = result.wrapDeletes.get(edge.parent)
        if (reasons === undefined)
          result.wrapDeletes.set(edge.parent, reason)
        else if (!reasons.split('; ').includes(reason))
          result.wrapDeletes.set(edge.parent, `${reasons}; ${reason}`)
      }
      if (nullColumns.length > 0) {
        result.nullOut.push({
          id: item.id,
          values: item.values,
          statements: [`UPDATE ONLY ${item.table} SET ${nullColumns.map(column => `${quoteIdent(column)} = NULL`).join(', ')} WHERE ${item.where};`],
        })
      }
    }
    return result
  }

  private async wholeRowItems(id: string, delta: WholeRowTableDelta, rows: WholeRowTableDelta['inserted'], statement: (values: RowValues, literals: Record<string, string>) => string) {
    const literals = await literalsOf(this.tx, rows.map(row => row.values), delta.columns)
    return rows.map((row, index) => {
      const text = statement(row.values, literals[index] ?? {})
      return {
        id: `${id}#${index}`,
        values: row.values,
        statements: Array.from<string>({ length: row.count }).fill(text),
      }
    })
  }

  private async currentRows(id: string, delta: PrimaryKeyTableDelta, keys: readonly string[]) {
    const raw = await selectByPrimaryKey(this.tx, id, delta.primaryKey, `${valuesExpression(delta.columns)} AS v, ${literalsExpression(delta.columns)} AS l`, keys)
    return new Map(raw.map((row) => {
      const parsed = currentRow.parse(row)
      return [parsed.k, parsed]
    }))
  }

  private requireRow(rows: Map<string, z.infer<typeof currentRow>>, key: string, id: string) {
    const row = rows.get(key)
    if (row === undefined)
      throw new SidegresError('INTERNAL_ERROR', `Row ${key} of ${id} changed while the delta was written`)
    return row
  }

  private async group(group: TableGroup, items: Map<string, RowItem[]>, phase: 'delete' | 'insert', wrap: ReadonlyMap<string, string>) {
    const present = group.tables.filter(id => (items.get(id)?.length ?? 0) > 0)
    if (present.length === 0)
      return
    if (group.cycle) {
      await this.wrapped(`foreign-key cycle: ${present.join(', ')}`, present.flatMap(id => items.get(id) ?? []))
      return
    }
    for (const id of present) {
      const rows = items.get(id) ?? []
      const ordered = group.selfReference === undefined
        ? rows
        : orderRows(rows, group.selfReference)
      if (ordered === null) {
        await this.wrapped(`self-referencing rows of ${id} form a cycle`, rows)
        continue
      }
      const sorted = phase === 'delete' && group.selfReference !== undefined
        ? [...ordered].reverse()
        : ordered
      const reason = wrap.get(id)
      if (reason === undefined)
        await this.out.statements(sorted)
      else
        await this.wrapped(reason, sorted)
    }
  }

  private async wrapped(reason: string, items: readonly RowItem[]) {
    await this.out.line(`-- ${headerText(reason)}; session_replication_role needs superuser on a real Postgres`)
    await this.out.line('SET LOCAL session_replication_role = replica;')
    await this.out.statements(items)
    await this.out.line('SET LOCAL session_replication_role = origin;')
  }

  private async sequences() {
    if (this.plan.sequences.length === 0) {
      return
    }
    const names = await renderLiterals(this.tx, this.plan.sequences.map(sequence => qualified(sequence.schema, sequence.name)))
    await this.out.line('SET CONSTRAINTS ALL IMMEDIATE;')
    for (const [index, sequence] of this.plan.sequences.entries()) {
      if (!SEQUENCE_VALUE.test(sequence.lastValue))
        throw new SidegresError('INTERNAL_ERROR', `Sequence ${sequence.schema}.${sequence.name} has an unexpected value ${sequence.lastValue}`)
      this.out.statementCount++
      await this.out.line(`SELECT pg_catalog.setval(${names[index] ?? 'NULL'}, ${sequence.lastValue}, ${sequence.isCalled});`)
    }
  }
}

/** Parents first, or `null` when the rows reference each other in a cycle. */
function orderRows(rows: readonly RowItem[], selfReference: readonly SelfReference[]) {
  const byTarget = selfReference.map((reference) => {
    const map = new Map<string, string>()
    for (const row of rows) {
      const target = tuple(row.values, reference.referencedColumns)
      if (target !== null)
        map.set(target, row.id)
    }
    return map
  })
  const order = orderSelfReferencingRows(rows.map(row => ({
    key: row.id,
    refKeys: selfReference.flatMap((reference, index) => {
      const source = tuple(row.values, reference.columns)
      const target = source === null
        ? undefined
        : byTarget[index]?.get(source)
      return target === undefined
        ? []
        : [target]
    }),
  })))
  if (order === null)
    return null
  const byId = new Map(rows.map(row => [row.id, row]))
  return order.flatMap(id => byId.get(id) ?? [])
}

/**
 * Renders the `sidegres delta v1` file: header, `BEGIN`, output settings, updates that move a foreign key away from a
 * deleted row, deletes (children first), inserts (parents first), the other updates, `setval`, `COMMIT`. Every value is
 * a `format('%L')` literal from Postgres under `OUTPUT_SETTINGS`.
 */
export async function renderDelta(options: RenderDeltaOptions): Promise<DeltaRenderResult> {
  const out = new Output(options.write)
  await out.line(DELTA_HEADER)
  await out.line(`-- baseline: ${headerText(options.header.baseline)}`)
  await out.line(`-- schema: ${options.plan.fingerprint}`)
  await out.line(`-- created: ${headerText(options.header.createdAt)} by sidegres ${TOOL_VERSION} (Postgres ${PG_MAJOR})`)
  await out.line('BEGIN;')
  for (const setting of OUTPUT_SETTINGS)
    await out.line(`${setting};`)
  const changes = await withOutputSettings(options.current, tx => new DeltaRenderer(tx, options.plan, out).render())
  await out.line('COMMIT;')
  await out.flush()
  return { changes, statementCount: out.statementCount }
}

/** `renderDelta` into `file`, written atomically. */
export async function writeDeltaFile(options: Omit<RenderDeltaOptions, 'write'> & { file: string, force: boolean }) {
  let result: DeltaRenderResult = { changes: [], statementCount: 0 }
  const sizeBytes = await writeAtomically(options.file, options.force, async (handle) => {
    result = await renderDelta({
      ...options,
      write: async (text) => {
        await handle.write(text)
      },
    })
  })
  return { ...result, sizeBytes }
}
