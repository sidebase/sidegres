import { execFileSync } from 'node:child_process'
import { accessSync } from 'node:fs'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

export default function setup() {
  const binary = process.env.SIDEGRES_TEST_CLI
  if (binary) {
    accessSync(binary)
    return
  }
  execFileSync('pnpm', ['-s', 'build'], { cwd: ROOT, stdio: 'inherit' })
}
