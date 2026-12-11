import type { ForeignKeyEdge, TableOrder } from '../../../src/transfer/diff/order.ts'
import { describe, expect, it } from 'vitest'
import { createPGlite } from '../../../src/database/index.ts'
import { orderSelfReferencingRows, orderTables, readForeignKeys } from '../../../src/transfer/diff/order.ts'

function edge(child: string, parent: string): ForeignKeyEdge {
  return {
    child,
    parent,
    columns: [`${parent}_id`],
    referencedColumns: ['id'],
  }
}

function plain(...tables: string[]) {
  return tables.map(table => ({
    tables: [table],
    cycle: false,
  }))
}

function insertTables(order: TableOrder) {
  return order.insert.map(group => group.tables)
}

describe('order', () => {
  it('orders a chain parents first for inserts and children first for deletes', () => {
    const order = orderTables(['c', 'b', 'a'], [
      edge('c', 'b'),
      edge('b', 'a'),
    ])

    expect(order.insert).toEqual(plain('a', 'b', 'c'))
    expect(order.delete).toEqual(plain('c', 'b', 'a'))
  })

  it('orders a diamond with ties broken by name', () => {
    const order = orderTables(['top', 'left', 'right', 'bottom'], [
      edge('left', 'top'),
      edge('right', 'top'),
      edge('bottom', 'left'),
      edge('bottom', 'right'),
    ])

    expect(order.insert).toEqual(plain('top', 'left', 'right', 'bottom'))
    expect(order.delete).toEqual(plain('bottom', 'right', 'left', 'top'))
  })

  it('keeps a self-referencing table out of cycles and names its self references', () => {
    const order = orderTables(['node', 'owner'], [
      edge('node', 'node'),
      edge('node', 'owner'),
    ])

    expect(order.insert).toEqual([
      {
        tables: ['owner'],
        cycle: false,
      },
      {
        tables: ['node'],
        cycle: false,
        selfReference: [
          {
            columns: ['node_id'],
            referencedColumns: ['id'],
          },
        ],
      },
    ])
    expect(order.delete[0]?.selfReference).toHaveLength(1)
  })

  it('leaves a self reference inside a multi-table cycle to the cycle group', () => {
    const order = orderTables(['a', 'b'], [
      edge('a', 'a'),
      edge('a', 'b'),
      edge('b', 'a'),
    ])

    expect(order.insert).toEqual([
      {
        tables: ['a', 'b'],
        cycle: true,
      },
    ])
  })

  it('groups a two-table cycle between its parents and children', () => {
    const order = orderTables(['a', 'b', 'root', 'leaf'], [
      edge('a', 'b'),
      edge('b', 'a'),
      edge('a', 'root'),
      edge('leaf', 'b'),
    ])

    expect(order.insert).toEqual([
      {
        tables: ['root'],
        cycle: false,
      },
      {
        tables: ['a', 'b'],
        cycle: true,
      },
      {
        tables: ['leaf'],
        cycle: false,
      },
    ])
    expect(order.delete).toEqual([
      {
        tables: ['leaf'],
        cycle: false,
      },
      {
        tables: ['b', 'a'],
        cycle: true,
      },
      {
        tables: ['root'],
        cycle: false,
      },
    ])
  })

  it('groups a three-table cycle', () => {
    const order = orderTables(['x', 'y', 'z', 'free'], [
      edge('x', 'y'),
      edge('y', 'z'),
      edge('z', 'x'),
    ])

    expect(order.insert).toEqual([
      {
        tables: ['free'],
        cycle: false,
      },
      {
        tables: ['x', 'y', 'z'],
        cycle: true,
      },
    ])
  })

  it('orders unrelated tables by name and ignores edges to unknown tables', () => {
    const order = orderTables(['b', 'c', 'a'], [
      edge('a', 'excluded'),
      edge('excluded', 'b'),
    ])

    expect(order.insert).toEqual(plain('a', 'b', 'c'))
    expect(order.delete).toEqual(plain('c', 'b', 'a'))
  })

  it('gives the same result for any input order', () => {
    const tables = ['e', 'd', 'c', 'b', 'a']
    const edges = [
      edge('b', 'a'),
      edge('c', 'a'),
      edge('d', 'e'),
      edge('e', 'd'),
      edge('c', 'd'),
    ]
    const expected = insertTables(orderTables(tables, edges))

    expect(insertTables(orderTables([...tables].reverse(), [...edges].reverse()))).toEqual(expected)
    expect(expected).toEqual([
      ['a'],
      ['b'],
      ['d', 'e'],
      ['c'],
    ])
  })

  it('reads foreign keys from the catalog as quoted ids', { timeout: 60_000 }, async () => {
    const { pglite } = await createPGlite()
    try {
      await pglite.exec(`
        CREATE SCHEMA "my schema";
        CREATE TABLE parent (id int PRIMARY KEY);
        CREATE TABLE "my schema"."Child" (id int PRIMARY KEY, parent_id int REFERENCES parent, self_id int REFERENCES "my schema"."Child");`)

      const edges = await readForeignKeys(pglite)

      expect(edges.sort((a, b) => a.parent.localeCompare(b.parent))).toEqual([
        {
          child: '"my schema"."Child"',
          parent: '"my schema"."Child"',
          columns: ['self_id'],
          referencedColumns: ['id'],
        },
        {
          child: '"my schema"."Child"',
          parent: '"public"."parent"',
          columns: ['parent_id'],
          referencedColumns: ['id'],
        },
      ])
    }
    finally {
      await pglite.close()
    }
  })

  describe('self-referencing rows', () => {
    const tree = [
      { key: 'root', refKeys: [] },
      {
        key: 'a',
        refKeys: ['root'],
      },
      {
        key: 'b',
        refKeys: ['root'],
      },
      {
        key: 'a1',
        refKeys: ['a'],
      },
      {
        key: 'a1x',
        refKeys: ['a1', 'outside'],
      },
      {
        key: 'b1',
        refKeys: ['b', 'b1'],
      },
    ]

    function shuffled<T>(items: readonly T[], seed: number) {
      const copy = [...items]
      let state = seed
      for (let i = copy.length - 1; i > 0; i--) {
        state = (state * 1103515245 + 12345) % 2147483648
        const j = state % (i + 1)
        const a = copy[i]
        const b = copy[j]
        if (a !== undefined && b !== undefined) {
          copy[i] = b
          copy[j] = a
        }
      }
      return copy
    }

    function assertParentsFirst(order: readonly string[]) {
      for (const row of tree) {
        for (const parent of row.refKeys.filter(key => key !== row.key && order.includes(key)))
          expect(order.indexOf(parent)).toBeLessThan(order.indexOf(row.key))
      }
    }

    it('orders a tree given in shuffled order parents first, the same for every input order', () => {
      const expected = orderSelfReferencingRows(tree)
      expect(expected).not.toBeNull()
      assertParentsFirst(expected ?? [])
      expect(expected).toHaveLength(tree.length)
      for (const seed of [1, 2, 3, 42, 99])
        expect(orderSelfReferencingRows(shuffled(tree, seed))).toEqual(expected)
    })

    it('gives deletes in reverse order, children first', () => {
      const deletes = [
        ...orderSelfReferencingRows(tree) ?? [],
      ].reverse()
      for (const row of tree) {
        for (const parent of row.refKeys.filter(key => key !== row.key && deletes.includes(key)))
          expect(deletes.indexOf(row.key)).toBeLessThan(deletes.indexOf(parent))
      }
    })

    it('returns null for a row cycle', () => {
      expect(orderSelfReferencingRows([
        {
          key: 'A',
          refKeys: ['B'],
        },
        {
          key: 'B',
          refKeys: ['A'],
        },
      ])).toBeNull()
      expect(orderSelfReferencingRows([
        { key: 'root', refKeys: [] },
        {
          key: 'x',
          refKeys: ['z', 'root'],
        },
        {
          key: 'y',
          refKeys: ['x'],
        },
        {
          key: 'z',
          refKeys: ['y'],
        },
      ])).toBeNull()
    })
  })
})
