import { readFileSync } from 'node:fs'
import { z } from 'zod'

/** Version of this package. `../package.json` holds for `src/version.ts` and for the bundled `dist/*.mjs` chunk. */
export const TOOL_VERSION = z.object({
  version: z.string(),
})
  .parse(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')))
  .version
