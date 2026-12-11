import type { CommandDef } from 'citty'
import type { DefaultSubCommand } from './argv.ts'
import { defineCommand } from 'citty'
import { addressArgs, DEFAULT_STOP_TIMEOUT_MS, globalArgs } from './args.ts'
import { validateCommandArgs } from './argv.ts'

interface ActionContext {
  args: Record<string, unknown>
  rawArgs: string[]
  cmd: Pick<CommandDef, 'args'>
}

type CommandRun = (args: Record<string, unknown>, rawArgs: readonly string[]) => Promise<void>

/** Commands whose second parameter is an injectable io never see `rawArgs`; use `actionWithRawArgs` for repeatable flags. */
function action(load: () => Promise<(args: Record<string, unknown>) => Promise<void>>) {
  return actionWithRawArgs(async () => {
    const run = await load()
    return args => run(args)
  })
}

function actionWithRawArgs(load: () => Promise<CommandRun>) {
  return async ({ args, rawArgs, cmd }: ActionContext) => {
    const { runCommand } = await import('./exitCodes.ts')
    await runCommand(async () => {
      const definitions = await (typeof cmd.args === 'function'
        ? cmd.args()
        : cmd.args)
      validateCommandArgs(rawArgs, definitions ?? {})
      await (await load())(args, rawArgs)
    })
  }
}

export const startArgs = {
  ...globalArgs,
  'port': {
    type: 'string',
    alias: 'p',
    description: 'Port, 0 = random free port (default 5432)',
    valueHint: 'n',
  },
  'host': { type: 'string', description: 'Comma-separated addresses (default 127.0.0.1,::1); no password, so only on a trusted network', valueHint: 'addr' },
  'memory': { type: 'boolean', description: 'Same as --data-dir memory://' },
  'lock-timeout': { type: 'string', description: 'Close a connection holding the lock longer than this while others wait (0 = off)', valueHint: 'ms' },
  'max-connections': { type: 'string', description: 'Refuse clients past this many open connections (default 100)', valueHint: 'n' },
  'extension': {
    type: 'string',
    alias: 'x',
    description: 'Comma-separated extension names',
    valueHint: 'names',
  },
  'auto-create-extension': {
    type: 'boolean',
    description: 'Create pg_trgm in public at startup and after public is recreated',
    negativeDescription: 'Disable automatic pg_trgm creation',
  },
  'sync-commit': { type: 'boolean', description: 'Flush every commit (default on disk)', negativeDescription: 'Use asynchronous commits' },
  'borrow-ms': { type: 'string', description: 'Borrow an idle open transaction after this many ms (default 0 = off)', valueHint: 'n' },
  'shadow-database': { type: 'string', description: 'Shadow database name (default prisma-shadow)', valueHint: 'name' },
  'shadow': { type: 'boolean', description: 'Serve the shadow database', negativeDescription: 'Disable the shadow database' },
  'health-file': { type: 'string', description: 'Empty file created when listening', valueHint: 'path' },
  'interactive': { type: 'boolean', description: 'Key shortcuts on a TTY', negativeDescription: 'Disable key shortcuts' },
  'seed': { type: 'boolean', description: 'Run the automatic seed action at start (default: seed.auto)', negativeDescription: 'Skip the automatic seed action' },
  'splash': { type: 'boolean', description: 'Animated logo during slow starts on a TTY', negativeDescription: 'Disable the boot splash' },
} as const

const startCommand = defineCommand({
  meta: { name: 'start', description: 'Start the server in the foreground' },
  args: startArgs,
  run: action(() => import('./commands/start.ts').then(module => module.start)),
})

const statusCommand = defineCommand({
  meta: { name: 'status', description: 'Show the server holding the home directory' },
  args: {
    ...globalArgs,
    ...addressArgs,
    json: { type: 'boolean', description: 'Print JSON' },
  },
  run: action(() => import('./commands/status.ts').then(module => module.status)),
})

const stopCommand = defineCommand({
  meta: { name: 'stop', description: 'Stop the running server' },
  args: {
    ...globalArgs,
    ...addressArgs,
    timeout: { type: 'string', description: `How long to wait for cleanup (default ${DEFAULT_STOP_TIMEOUT_MS})`, valueHint: 'ms' },
  },
  run: action(() => import('./commands/stop.ts').then(module => module.stop)),
})

const exportCommand = defineCommand({
  meta: { name: 'export', description: 'Write the database to a .tgz archive or .sql file' },
  args: {
    ...globalArgs,
    ...addressArgs,
    'file': { type: 'positional', description: 'Target file (.tgz, .tar.gz or .sql)', required: true },
    'format': { type: 'string', description: 'sql or tgz (default: from the file extension)', valueHint: 'format' },
    'only-structure': { type: 'boolean', description: 'SQL only: no rows' },
    'only-data': { type: 'boolean', description: 'SQL only: no DDL' },
    'since': { type: 'string', description: 'Write a delta against a snapshot, @import, @capture or a .tgz', valueHint: 'baseline' },
    'force': { type: 'boolean', description: 'Overwrite an existing file' },
  },
  run: action(() => import('./commands/export.ts').then(module => module.exportCommandRun)),
})

const importCommand = defineCommand({
  meta: { name: 'import', description: 'Load a .tgz archive, PostgreSQL .dump, .sql file or delta into the database' },
  args: {
    ...globalArgs,
    ...addressArgs,
    'file': { type: 'positional', description: 'File to import', required: true },
    'replace': { type: 'boolean', description: 'New database from the file, then swap' },
    'merge': { type: 'boolean', description: 'Apply SQL, a PostgreSQL dump or a delta in one transaction' },
    'on-conflict': { type: 'string', description: 'Delta only: error, update or skip', valueHint: 'mode' },
    'baseline': { type: 'boolean', description: 'Save the @import baseline after a replace (--no-baseline skips it)' },
    'strict': { type: 'boolean', description: 'Delta: a schema mismatch is an error' },
    'set': { type: 'string', description: 'SQL and dumps: custom setting for the import, repeatable (e.g. demo.target_date=2026-01-31)', valueHint: 'key=value' },
  },
  run: actionWithRawArgs(() => import('./commands/import.ts').then(module => module.importCommandRun)),
})

const nameArg = { type: 'positional', description: 'Snapshot name', required: true } as const

const snapshotCommand = defineCommand({
  meta: { name: 'snapshot', description: 'Save, list, restore and delete named snapshots' },
  subCommands: {
    save: defineCommand({
      meta: { name: 'save', description: 'Save the current database as a snapshot' },
      args: {
        ...globalArgs,
        ...addressArgs,
        name: nameArg,
        force: { type: 'boolean', description: 'Overwrite an existing snapshot' },
      },
      run: action(() => import('./commands/snapshot.ts').then(module => module.snapshotSaveRun)),
    }),
    list: defineCommand({
      meta: { name: 'list', description: 'List snapshots' },
      args: {
        ...globalArgs,
        ...addressArgs,
        json: { type: 'boolean', description: 'Print JSON' },
      },
      run: action(() => import('./commands/snapshot.ts').then(module => module.snapshotListRun)),
    }),
    restore: defineCommand({
      meta: { name: 'restore', description: 'Replace the database with a snapshot' },
      args: {
        ...globalArgs,
        ...addressArgs,
        name: nameArg,
      },
      run: action(() => import('./commands/snapshot.ts').then(module => module.snapshotRestoreRun)),
    }),
    delete: defineCommand({
      meta: { name: 'delete', description: 'Delete a snapshot' },
      args: {
        ...globalArgs,
        ...addressArgs,
        name: nameArg,
      },
      run: action(() => import('./commands/snapshot.ts').then(module => module.snapshotDeleteRun)),
    }),
  },
})

const captureCommand = defineCommand({
  meta: { name: 'capture', description: 'Record changes since a baseline and write them as a delta' },
  subCommands: {
    start: defineCommand({
      meta: { name: 'start', description: 'Save the @capture baseline and start capturing' },
      args: {
        ...globalArgs,
        ...addressArgs,
        restart: { type: 'boolean', description: 'Replace the baseline of an active capture' },
      },
      run: action(() => import('./commands/capture.ts').then(module => module.captureStartRun)),
    }),
    stop: defineCommand({
      meta: { name: 'stop', description: 'Write the delta since @capture and end the capture' },
      args: {
        ...globalArgs,
        ...addressArgs,
        file: { type: 'positional', description: 'Delta file (default ./delta-<timestamp>.sql)', required: false },
        discard: { type: 'boolean', description: 'End the capture without writing a file' },
        force: { type: 'boolean', description: 'Overwrite an existing file' },
      },
      run: action(() => import('./commands/capture.ts').then(module => module.captureStopRun)),
    }),
    status: defineCommand({
      meta: { name: 'status', description: 'Show whether a capture is active' },
      args: {
        ...globalArgs,
        ...addressArgs,
        json: { type: 'boolean', description: 'Print JSON' },
      },
      run: action(() => import('./commands/capture.ts').then(module => module.captureStatusRun)),
    }),
  },
})

const resetCommand = defineCommand({
  meta: { name: 'reset', description: 'Delete all data, or restore a snapshot with --to' },
  args: {
    ...globalArgs,
    ...addressArgs,
    to: { type: 'string', description: 'Restore this snapshot instead of an empty database', valueHint: 'snapshot' },
  },
  run: action(() => import('./commands/reset.ts').then(module => module.resetCommandRun)),
})

const seedSetArg = {
  type: 'string',
  description: 'Seed param key=value, repeatable. `key=` restores the manifest default; an explicit null in the config keeps a param unset.',
  valueHint: 'key=value',
} as const
const jsonArg = { type: 'boolean', description: 'Print JSON' } as const

const seedSubCommands = {
  run: defineCommand({
    meta: { name: 'run', description: 'Seed the database (default when no sub-command is given)' },
    args: {
      ...globalArgs,
      ...addressArgs,
      set: seedSetArg,
      tag: { type: 'string', description: 'Release tag of the seed source', valueHint: 'tag' },
      verify: { type: 'boolean', description: 'Run the verify step (--no-verify skips it)' },
      json: jsonArg,
    },
    run: actionWithRawArgs(() => import('./commands/seed.ts').then(module => module.seedRunRun)),
  }),
  refresh: defineCommand({
    meta: { name: 'refresh', description: 'Run the refresh step on the live database' },
    args: {
      ...globalArgs,
      ...addressArgs,
      set: seedSetArg,
      json: jsonArg,
    },
    run: actionWithRawArgs(() => import('./commands/seed.ts').then(module => module.seedRefreshRun)),
  }),
  reset: defineCommand({
    meta: { name: 'reset', description: 'Restore the seeded state (@seed), refreshing it when stale' },
    args: {
      ...globalArgs,
      ...addressArgs,
      json: jsonArg,
    },
    run: action(() => import('./commands/seed.ts').then(module => module.seedResetRun)),
  }),
  undo: defineCommand({
    meta: { name: 'undo', description: 'Restore the data from before the last seed (@pre-seed)' },
    args: {
      ...globalArgs,
      ...addressArgs,
      json: jsonArg,
    },
    run: action(() => import('./commands/seed.ts').then(module => module.seedUndoRun)),
  }),
  verify: defineCommand({
    meta: { name: 'verify', description: 'Run the verify step read-only against the live database' },
    args: {
      ...globalArgs,
      ...addressArgs,
      json: jsonArg,
    },
    run: action(() => import('./commands/seed.ts').then(module => module.seedVerifyRun)),
  }),
  status: defineCommand({
    meta: { name: 'status', description: 'Show the seed state' },
    args: {
      ...globalArgs,
      ...addressArgs,
      json: jsonArg,
    },
    run: action(() => import('./commands/seed.ts').then(module => module.seedStatusRun)),
  }),
  prune: defineCommand({
    meta: { name: 'prune', description: 'Remove cached seed releases' },
    args: {
      ...globalArgs,
      all: { type: 'boolean', description: 'Empty the whole cache' },
      json: jsonArg,
    },
    run: action(() => import('./commands/seed.ts').then(module => module.seedPruneRun)),
  }),
}

const seedCommand = defineCommand({
  meta: { name: 'seed', description: 'Seed the database with test data (default: seed run)' },
  subCommands: seedSubCommands,
})

const upgradeCommand = defineCommand({
  meta: { name: 'upgrade', description: 'Convert a data directory of an older Postgres major (needs network access)' },
  args: {
    ...globalArgs,
    'extension': startArgs.extension,
    'from-pglite': { type: 'string', description: 'PGlite version that created the data directory, for majors without a known version', valueHint: 'version' },
  },
  run: action(() => import('./commands/upgrade.ts').then(module => module.upgradeCommandRun)),
})

export const subCommands = {
  start: startCommand,
  status: statusCommand,
  stop: stopCommand,
  export: exportCommand,
  import: importCommand,
  snapshot: snapshotCommand,
  capture: captureCommand,
  reset: resetCommand,
  seed: seedCommand,
  upgrade: upgradeCommand,
}

export const defaultSubCommands: Readonly<Record<string, DefaultSubCommand>> = {
  seed: {
    name: 'run',
    subCommands: new Set(Object.keys(seedSubCommands)),
  },
}
