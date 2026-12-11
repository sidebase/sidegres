import type { PGliteLike } from '../../database/index.ts'
import type { DumpOldResult } from '../types.ts'

export function tableInventory(pg: Pick<PGliteLike, 'query'>): Promise<DumpOldResult>
