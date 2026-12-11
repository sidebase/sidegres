import type { DumpMethod, UpgradeMethod } from '../types.ts'
import { serverMethod } from './server.ts'
import { wasmMethod } from './wasm.ts'

export const UPGRADE_METHODS: Readonly<Record<DumpMethod, UpgradeMethod>> = Object.freeze({
  wasm: wasmMethod,
  server: serverMethod,
})
