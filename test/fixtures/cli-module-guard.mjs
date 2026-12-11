import { registerHooks } from 'node:module'
import process from 'node:process'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (process.env.CLI_TEST_SKIP_ENGINE === '1' && /^@electric-sql\/pglite(?:\/|$)/.test(specifier)) {
      throw new Error(`Unexpected database engine import: ${specifier}`)
    }
    if (/(?:^|\/)splash(?:Art)?(?:-[^/]+)?\.[cm]?[jt]s$/.test(specifier)) {
      throw new Error(`Unexpected splash import: ${specifier}`)
    }
    return nextResolve(specifier, context)
  },
})
