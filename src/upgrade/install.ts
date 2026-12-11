import type { RunProcessOptions } from './child.ts'
import type { InstallOld, InstallOldContext } from './types.ts'
import { mkdir, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { join } from 'pathe'
import { SidegresError } from '../errors.ts'
import { errorCode } from '../home/index.ts'
import { errorMessage } from '../transfer/sql/apply.ts'
import { runProcess } from './child.ts'

async function windowsHasPnpm(options: RunProcessOptions) {
  const systemRoot = process.env.SystemRoot
  const where = systemRoot
    ? join(systemRoot, 'System32', 'where.exe')
    : 'where.exe'
  try {
    await runProcess(where, ['/q', 'pnpm'], { ...options, shell: false })
    return true
  }
  catch (error) {
    if (error instanceof SidegresError && typeof error.details === 'object' && error.details !== null
      && 'code' in error.details && error.details.code === 1) {
      return false
    }
    throw error
  }
}

/** Exact versions, no install scripts, outside any workspace: `pnpm add`, or `npm install` when pnpm is not installed. */
export const installOld: InstallOld = async (context: InstallOldContext) => {
  const { installDir, packages, logger, signal } = context
  await mkdir(installDir, { recursive: true })
  await writeFile(join(installDir, 'package.json'), `${JSON.stringify({ name: 'sidegres-upgrade', private: true, type: 'module' })}\n`)
  const options = {
    cwd: installDir,
    signal,
    logger,
    shell: process.platform === 'win32',
  }
  try {
    if (!options.shell || await windowsHasPnpm(options)) {
      try {
        await runProcess('pnpm', [
          'add',
          '--ignore-workspace',
          '--ignore-scripts',
          '--save-exact',
          ...packages,
        ], options)
        return
      }
      catch (error) {
        if (options.shell || errorCode(error) !== 'ENOENT') {
          throw error
        }
      }
    }
    logger.debug('pnpm not found, installing with npm')
    await runProcess('npm', [
      'install',
      '--ignore-scripts',
      '--save-exact',
      '--no-audit',
      '--no-fund',
      ...packages,
    ], options)
  }
  catch (error) {
    const reason = error instanceof SidegresError
      ? error.message
      : errorMessage(error)
    throw new SidegresError('UPGRADE_FAILED', `Installing ${packages.join(', ')} failed (needs network access to the npm registry): ${reason}`, {
      cause: error,
      details: { packages },
    })
  }
}
