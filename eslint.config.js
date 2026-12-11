import antfu from '@antfu/eslint-config'

const FOLDERS = [
  'protocol',
  'config',
  'home',
  'database',
  'prisma',
  'server',
  'transfer',
  'control',
  'upgrade',
  'seed',
  'cli',
]
const APP_FILES = [
  'createServer',
  'offline',
  'storage',
  'index',
]

const ALLOWED = {
  protocol: [],
  config: [],
  home: [],
  database: ['protocol'],
  prisma: ['protocol', 'database'],
  server: ['protocol', 'database', 'prisma'],
  transfer: ['database', 'home', 'config'],
  control: ['database', 'home', 'config'],
  upgrade: ['transfer', 'home'],
  seed: [
    'transfer',
    'database',
    'home',
    'config',
    'server',
    'prisma',
  ],
}

/**
 * Dependency-free files a folder may import from an otherwise forbidden folder (config: brand.ts at runtime, define.ts
 * for types; seed: the status wire schema its summary type derives from; transfer: the wire path's SQL guards, which
 * imports apply too; they import only server/sqlTokens.ts).
 */
const ALLOWED_FILES = {
  config: {
    seed: ['brand.ts', 'define.ts'],
  },
  transfer: {
    server: [
      'conversionGuard.ts',
      'copyGuard.ts',
      'lowLevelGuard.ts',
      'settingsGuard.ts',
      'subscriptionGuard.ts',
    ],
  },
  seed: {
    control: ['status.ts'],
  },
}

const MAX_DEPTH = 4

/** Part of every `no-restricted-imports` block: flat config replaces rule options instead of merging them. */
const RESTRICTED_PATHS = [
  {
    name: '@clack/prompts',
    importNames: ['spinner', 'progress', 'tasks'],
    message: 'They read process.stdin and call process.exit on Esc; use the own phase line (cli/tui/phases.ts).',
  },
]

function escape(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function prefix(depth) {
  return depth === 0
    ? '\\./'
    : `(?:\\.\\./){${depth}}`
}

function folderPattern(depth, name, exceptFiles = []) {
  const except = exceptFiles.length === 0
    ? ''
    : `(?!(?:${exceptFiles.map(escape).join('|')})$)`
  return `^${prefix(depth)}${escape(name)}(?:/${except}|$)`
}

function appFilePattern(depth, name) {
  return `^${prefix(depth)}${escape(name)}(?:\\.ts)?$`
}

function restrict(files, patterns) {
  return {
    files,
    rules: {
      'no-restricted-imports': [
        'error',
        { paths: RESTRICTED_PATHS, patterns },
      ],
    },
  }
}

function folderBoundaries() {
  const blocks = []
  for (const [folder, allowed] of Object.entries(ALLOWED)) {
    const forbiddenFolders = FOLDERS.filter(name => name !== folder && !allowed.includes(name))
    for (let depth = 1; depth <= MAX_DEPTH; depth++) {
      const files = [`src/${folder}/${'*/'.repeat(depth - 1)}*.ts`]
      blocks.push(restrict(files, [
        ...forbiddenFolders.map(name => ({
          regex: folderPattern(depth, name, ALLOWED_FILES[folder]?.[name]),
          message: `src/${folder} may not import src/${name} (folder dependency direction).`,
        })),
        ...APP_FILES.map(name => ({
          regex: appFilePattern(depth, name),
          message: `src/${folder} may not import the app layer src/${name}.ts.`,
        })),
      ]))
    }
  }
  blocks.push(restrict(APP_FILES.map(name => `src/${name}.ts`), [
    {
      regex: folderPattern(0, 'cli'),
      message: 'The app layer may not import src/cli.',
    },
  ]))
  return blocks
}

export default antfu(
  {
    ignores: [
      'local.*',
      'test/.tmp',
      'test/prisma/v*/generated',
      'test/prisma/v*/prisma',
    ],
  },
  {
    rules: {
      'no-restricted-imports': [
        'error',
        { paths: RESTRICTED_PATHS },
      ],
    },
  },
  ...folderBoundaries(),
)
