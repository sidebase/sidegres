import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'

const SHARED_DIR = join(import.meta.dirname, 'schema')

/** Writes `<fixture>/prisma/schema.prisma` (header + shared models) and a fresh copy of the shared migrations. */
export async function prepareFixture(fixtureDir: string) {
  const outDir = join(fixtureDir, 'prisma')
  const header = await readFile(join(fixtureDir, 'header.prisma'), 'utf8')
  const models = await readFile(join(SHARED_DIR, 'models.prisma'), 'utf8')
  await rm(outDir, { recursive: true, force: true })
  await mkdir(outDir, { recursive: true })
  await writeFile(join(outDir, 'schema.prisma'), `${header.trimEnd()}\n\n${models}`)
  await cp(join(SHARED_DIR, 'migrations'), join(outDir, 'migrations'), { recursive: true })
}

if (process.argv[1] === import.meta.filename) {
  prepareFixture(process.cwd()).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error
      ? error.stack
      : String(error)}\n`)
    process.exitCode = 1
  })
}
