export interface LiveCounts {
  tableCount: number
  rowCount: number
}

function plural(count: number, word: string) {
  return `${count.toLocaleString('en-US')} ${word}${count === 1
    ? ''
    : 's'}`
}

/** What a non-empty database holds, for consent questions and `SEED_DATA_PRESENT`. */
export function describeLiveData(counts: LiveCounts): string {
  return counts.tableCount > 0
    ? `${plural(counts.tableCount, 'table')} and ${plural(counts.rowCount, 'row')}`
    : 'no tables but other objects (schemas, views, sequences, functions, types, roles or databases)'
}
