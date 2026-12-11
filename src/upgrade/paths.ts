import { join } from 'pathe'
import { packageLayout } from '../packageLayout.ts'

/** Absolute path of the package entry a child can import `createServer` from. */
export function packageEntry(moduleUrl?: string) {
  const { root, mode } = packageLayout(moduleUrl)
  return mode === 'src'
    ? join(root, 'src', 'index.ts')
    : join(root, 'dist', 'index.mjs')
}

/** `src/upgrade/children/<name>` or, built, `dist/upgrade/children/<name>`. */
export function childScript(name: string, moduleUrl?: string) {
  const { root, mode } = packageLayout(moduleUrl)
  return mode === 'src'
    ? join(root, 'src', 'upgrade', 'children', name)
    : join(root, 'dist', 'upgrade', 'children', name)
}

/** The plain-JS pg_dump framer staged next to the dump child: `src/transfer/sql/` or, built, `dist/transfer/sql/`. */
export function messageFramerScript(moduleUrl?: string) {
  const { root, mode } = packageLayout(moduleUrl)
  return mode === 'src'
    ? join(root, 'src', 'transfer', 'sql', 'messageFramer.mjs')
    : join(root, 'dist', 'transfer', 'sql', 'messageFramer.mjs')
}
