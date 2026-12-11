import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'pathe'
import { PACKAGE_NAME, packageLayout } from '../packageLayout.ts'

let registered = false

function isModuleNotFound(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ERR_MODULE_NOT_FOUND'
}

function ownEntryUrl() {
  const { root, mode } = packageLayout()
  // Self-reference honours the package's `exports`; in development the entry is the source.
  return mode === 'src'
    ? pathToFileURL(join(root, 'src', 'index.ts')).href
    : import.meta.resolve(PACKAGE_NAME)
}

/**
 * Lets a config file `import { defineConfig } from '@sidebase/sidegres'` when Sidegres is installed globally: if the import does not
 * resolve from the file's own location, it gets the running package. A local install still wins.
 */
export function resolveOwnPackageAsFallback() {
  if (registered) {
    return
  }
  registered = true
  let entry: string | undefined
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context)
      }
      catch (error) {
        if (specifier !== PACKAGE_NAME || !isModuleNotFound(error)) {
          throw error
        }
        entry ??= ownEntryUrl()
        return { url: entry, shortCircuit: true }
      }
    },
  })
}
