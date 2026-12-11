import process from 'node:process'
import { defineCommand, runMain } from 'citty'
import { SidegresError } from '../errors.ts'
import { TOOL_VERSION } from '../version.ts'
import { wantsVersion, withDefaultCommand } from './argv.ts'
import { defaultSubCommands, subCommands } from './commands.ts'

const main = defineCommand({
  meta: {
    name: 'sidegres',
    version: TOOL_VERSION,
    description: 'Postgres wire-protocol server for PGlite',
  },
  subCommands,
})

const rawArgs = withDefaultCommand(process.argv.slice(2), new Set(Object.keys(subCommands)), defaultSubCommands)
const [commandName, firstArg] = rawArgs
const command = Object.entries(subCommands).find(([name]) => name === commandName)?.[1]
// citty answers --version only as the sole argument; every command should.
if (wantsVersion(rawArgs)) {
  process.stdout.write(`${TOOL_VERSION}\n`)
}
else if (command?.subCommands && firstArg?.startsWith('-') && !rawArgs.includes('--help') && !rawArgs.includes('-h')) {
  // Citty discards the arguments before a nested subcommand.
  const { runCommand } = await import('./exitCodes.ts')
  await runCommand(async () => {
    throw new SidegresError('USAGE', `Put ${firstArg} after the subcommand`)
  })
}
else {
  void runMain(main, { rawArgs })
}
