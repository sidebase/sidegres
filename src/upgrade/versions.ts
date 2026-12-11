/** PGlite (and matching `pglite-tools`) release that opens data directories of an older Postgres major. */
export interface OldPgliteVersions {
  pglite: string
  /** `null`: no WASM `pg_dump` exists for that major; the data is dumped with the machine's `pg_dump`. */
  tools: string | null
}

export const UPGRADE_VERSIONS: Readonly<Record<string, Readonly<OldPgliteVersions>>> = Object.freeze({
  17: Object.freeze({ pglite: '0.4.6', tools: '0.3.6' }),
  16: Object.freeze({ pglite: '0.2.13', tools: null }),
})
