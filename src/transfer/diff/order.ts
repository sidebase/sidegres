import type { Queryable } from '../counts.ts'
import { z } from 'zod'
import { byCodeUnits, userSchemaFilter } from './fingerprint.ts'
import { qualified } from './identifiers.ts'

/** `child` has a foreign key (`columns` → `parent.referencedColumns`); tables are `qualified()` ids. */
export interface ForeignKeyEdge {
  child: string
  parent: string
  columns: string[]
  referencedColumns: string[]
}

export interface SelfReference {
  columns: string[]
  referencedColumns: string[]
}

/**
 * Tables applied together. `cycle`: a strongly connected component of more than one table; the writer disables
 * foreign-key checks around it. A single self-referencing table is no cycle but carries `selfReference`: the writer
 * orders its changed rows with `orderSelfReferencingRows` and falls back to the cycle wrap only when that gives `null`.
 */
export interface TableGroup {
  tables: string[]
  cycle: boolean
  selfReference?: SelfReference[]
}

export interface SelfReferencingRow {
  key: string
  /** Keys of the rows this row references in the same table. */
  refKeys: readonly string[]
}

export interface TableOrder {
  /** Parents first. */
  insert: TableGroup[]
  /** Children first: `insert` reversed. */
  delete: TableGroup[]
}

const FOREIGN_KEYS_SQL = `
SELECT cn.nspname AS child_schema, cc.relname AS child_table, pn.nspname AS parent_schema, pc.relname AS parent_table,
  (SELECT json_agg(a.attname ORDER BY k.ord) FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
    JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum) AS columns,
  (SELECT json_agg(a.attname ORDER BY k.ord) FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
    JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum) AS referenced_columns
FROM pg_constraint con
JOIN pg_class cc ON cc.oid = con.conrelid
JOIN pg_namespace cn ON cn.oid = cc.relnamespace
JOIN pg_class pc ON pc.oid = con.confrelid
JOIN pg_namespace pn ON pn.oid = pc.relnamespace
WHERE con.contype = 'f' AND ${userSchemaFilter('cn')}
ORDER BY con.conname`

const foreignKeyRow = z.object({
  child_schema: z.string(),
  child_table: z.string(),
  parent_schema: z.string(),
  parent_table: z.string(),
  columns: z.array(z.string()),
  referenced_columns: z.array(z.string()),
})

export async function readForeignKeys(db: Queryable): Promise<ForeignKeyEdge[]> {
  const { rows } = await db.query<unknown>(FOREIGN_KEYS_SQL)
  return rows.map((raw) => {
    const row = foreignKeyRow.parse(raw)
    return {
      child: qualified(row.child_schema, row.child_table),
      parent: qualified(row.parent_schema, row.parent_table),
      columns: row.columns,
      referencedColumns: row.referenced_columns,
    }
  })
}

/** Tarjan's algorithm; components come out children before parents (a component after everything it references). */
function stronglyConnected(nodes: readonly string[], references: ReadonlyMap<string, readonly string[]>) {
  const index = new Map<string, number>()
  const lowLink = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const components: string[][] = []

  function visit(node: string) {
    const nodeIndex = index.size
    index.set(node, nodeIndex)
    lowLink.set(node, nodeIndex)
    stack.push(node)
    onStack.add(node)
    for (const next of references.get(node) ?? []) {
      const nextIndex = index.get(next)
      if (nextIndex === undefined) {
        visit(next)
        lowLink.set(node, Math.min(lowLink.get(node) ?? nodeIndex, lowLink.get(next) ?? nodeIndex))
      }
      else if (onStack.has(next)) {
        lowLink.set(node, Math.min(lowLink.get(node) ?? nodeIndex, nextIndex))
      }
    }
    if (lowLink.get(node) === nodeIndex) {
      const component: string[] = []
      let member: string | undefined
      do {
        member = stack.pop()
        if (member !== undefined) {
          onStack.delete(member)
          component.push(member)
        }
      } while (member !== undefined && member !== node)
      components.push(component.sort(byCodeUnits))
    }
  }

  for (const node of nodes) {
    if (!index.has(node))
      visit(node)
  }
  return components
}

/**
 * Insert and delete order for `tables`. Edges to tables outside the list are ignored. Deterministic: among groups that
 * are ready, the one with the smallest table name comes first.
 */
export function orderTables(tables: readonly string[], edges: readonly ForeignKeyEdge[]): TableOrder {
  const nodes = [
    ...new Set(tables),
  ].sort(byCodeUnits)
  const known = new Set(nodes)
  const references = new Map<string, string[]>()
  const selfReferences = new Map<string, SelfReference[]>()
  for (const { child, parent, columns, referencedColumns } of edges) {
    if (!known.has(child) || !known.has(parent))
      continue
    if (child === parent) {
      selfReferences.set(child, [
        ...selfReferences.get(child) ?? [],
        {
          columns,
          referencedColumns,
        },
      ])
      continue
    }
    const list = references.get(child) ?? []
    if (!list.includes(parent))
      list.push(parent)
    references.set(child, list)
  }
  for (const list of references.values())
    list.sort(byCodeUnits)

  const components = stronglyConnected(nodes, references)
  const componentOf = new Map<string, number>()
  components.forEach((component, id) => component.forEach(table => componentOf.set(table, id)))

  const waitingOn = components.map(() => new Set<number>())
  const dependents = components.map(() => new Set<number>())
  components.forEach((component, id) => {
    for (const table of component) {
      for (const parent of references.get(table) ?? []) {
        const parentId = componentOf.get(parent)
        if (parentId !== undefined && parentId !== id) {
          waitingOn[id]?.add(parentId)
          dependents[parentId]?.add(id)
        }
      }
    }
  })

  function firstName(id: number) {
    return components[id]?.[0] ?? ''
  }

  const ready = components.map((_, id) => id).filter(id => waitingOn[id]?.size === 0)
  const insert: TableGroup[] = []
  while (ready.length > 0) {
    ready.sort((a, b) => byCodeUnits(firstName(a), firstName(b)))
    const id = ready.shift()
    const component = id === undefined
      ? undefined
      : components[id]
    if (id === undefined || component === undefined)
      break
    const selfReference = component.length === 1
      ? selfReferences.get(component[0] ?? '')
      : undefined
    insert.push(selfReference === undefined
      ? {
          tables: component,
          cycle: component.length > 1,
        }
      : {
          tables: component,
          cycle: false,
          selfReference,
        })
    for (const dependent of dependents[id] ?? []) {
      const waiting = waitingOn[dependent]
      waiting?.delete(id)
      if (waiting?.size === 0)
        ready.push(dependent)
    }
  }

  return {
    insert,
    delete: [...insert].reverse().map(group => ({
      ...group,
      tables: [...group.tables].reverse(),
    })),
  }
}

/**
 * Changed rows of a self-referencing table, parents first (deletes use the reverse), ties broken by key. References to
 * rows outside `rows` and of a row to itself are ignored. `null` when the rows reference each other in a cycle.
 */
export function orderSelfReferencingRows(rows: readonly SelfReferencingRow[]): string[] | null {
  const parents = new Map<string, string[]>()
  for (const row of rows)
    parents.set(row.key, [])
  for (const row of rows) {
    const list = new Set(row.refKeys.filter(key => key !== row.key && parents.has(key)))
    parents.set(row.key, [...list].sort(byCodeUnits))
  }

  const done = new Set<string>()
  const visiting = new Set<string>()
  const ordered: string[] = []
  for (const start of [
    ...parents.keys(),
  ].sort(byCodeUnits)) {
    if (done.has(start))
      continue
    const stack = [
      { key: start, next: 0 },
    ]
    visiting.add(start)
    while (stack.length > 0) {
      const top = stack[stack.length - 1]
      if (top === undefined)
        break
      const parent = parents.get(top.key)?.[top.next]
      if (parent === undefined) {
        stack.pop()
        visiting.delete(top.key)
        done.add(top.key)
        ordered.push(top.key)
        continue
      }
      top.next += 1
      if (visiting.has(parent))
        return null
      if (!done.has(parent)) {
        visiting.add(parent)
        stack.push({ key: parent, next: 0 })
      }
    }
  }
  return ordered
}
