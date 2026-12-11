import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/cli/main.ts', 'src/transfer/sql/dumpWorker.ts'],
  format: 'esm',
  platform: 'node',
  target: 'node24',
  dts: true,
  treeshake: {
    moduleSideEffects: [
      // Drop the unused import left by declaration bundling.
      { test: /^@electric-sql\/pglite$/, external: true, sideEffects: false },
    ],
  },
  clean: true,
  copy: [
    { from: 'src/upgrade/children', to: 'dist/upgrade' },
    { from: 'src/transfer/sql/messageFramer.mjs', to: 'dist/transfer/sql' },
  ],
  deps: {
    neverBundle: true,
  },
})
