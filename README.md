<div align="center">
  <p>
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sidebase/sidegres/main/assets/banner-dark.svg">
      <img src="https://raw.githubusercontent.com/sidebase/sidegres/main/assets/banner-light.svg" alt="sidegres" width="520">
    </picture>
  </p>
  <p>
    <a href="https://www.npmjs.com/package/@sidebase/sidegres">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/npm/v/@sidebase/sidegres?logo=npm&label=npm&color=5bf3c7&labelColor=202127&logoColor=5bf3c7">
        <img alt="npm version" src="https://img.shields.io/npm/v/@sidebase/sidegres?logo=npm&label=npm&color=1a7f52&labelColor=e2e2e3&logoColor=1a7f52"/>
      </picture>
    </a>
    <a href="https://nodejs.org">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/node/v/@sidebase/sidegres?logo=nodedotjs&label=node&color=42b883&labelColor=202127&logoColor=42b883">
        <img alt="Node engine" src="https://img.shields.io/node/v/@sidebase/sidegres?logo=nodedotjs&label=node&color=30a36c&labelColor=e2e2e3&logoColor=30a36c"/>
      </picture>
    </a>
    <a href="https://github.com/sidebase/sidegres/actions/workflows/ci-pr.yml">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/github/actions/workflow/status/sidebase/sidegres/ci-pr.yml?branch=main&logo=githubactions&label=ci&color=7bceb6&labelColor=202127&logoColor=7bceb6">
        <img alt="CI status" src="https://img.shields.io/github/actions/workflow/status/sidebase/sidegres/ci-pr.yml?branch=main&logo=githubactions&label=ci&color=179974&labelColor=e2e2e3&logoColor=179974"/>
      </picture>
    </a>
    <a href="https://github.com/sidebase/sidegres/blob/main/LICENSE">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/badge/license-MIT-30a36c?labelColor=202127">
        <img alt="MIT License" src="https://img.shields.io/badge/license-MIT-0f6a45?labelColor=e2e2e3"/>
      </picture>
    </a>
  </p>
</div>

<p align="center">A local Postgres for development in one npm package, without Docker. Tuned for Prisma.</p>

<p align="center">
  <a href="#quick-start">Quick&nbsp;start</a> ·
  <a href="#prisma">Prisma</a> ·
  <a href="docs/cli.md">CLI&nbsp;reference</a> ·
  <a href="#export-import-and-snapshots">Data&nbsp;transfer</a> ·
  <a href="#seed">Seed</a> ·
  <a href="docs/differences.md">Differences&nbsp;from&nbsp;Postgres</a>
</p>

sidegres runs [PGlite](https://pglite.dev) (Postgres 18 compiled to WASM) behind its own Postgres wire-protocol server, so Prisma, `psql`, `pg_dump` and apps with a connection pool connect to it like to any local Postgres. It also exports and imports data, keeps named snapshots, records changed rows as small SQL files and seeds test data.

## Install

You need Node.js 24 or newer. Linux and macOS are supported, Windows is best effort.

Add it to your project:

```sh
pnpm add -D @sidebase/sidegres
```

Or install it globally:

```sh
pnpm add -g @sidebase/sidegres
```

## Quick start

Start the server in the foreground:

```sh
sidegres
```

```
sidegres 0.1.0  ·  Postgres 18.7 (PGlite 0.5.17)

  data       ./.sidegres/data
  listening  127.0.0.1:5432, [::1]:5432
  settings   sync commit on

  DATABASE_URL         postgres://postgres@localhost:5432/postgres
  DIRECT_DATABASE_URL  postgres://postgres@localhost:5432/postgres
  SHADOW_DATABASE_URL  postgres://postgres@localhost:5432/prisma-shadow
```

Connect with any Postgres client:

```sh
psql postgres://postgres@localhost:5432/postgres
```

The data lives in `./.sidegres`, so add that to your `.gitignore`. For a throwaway database in memory, start with `--memory`. When stdout is not a terminal, the startup output ends with `listening on port <n>`, so scripts can wait for it.

There is no password and no TLS: anyone who can reach the port has full access. It listens only on this machine unless you pass `--host`, so keep it that way outside a trusted network.

## Prisma

Copy the URLs from the banner into your project. Connections to `prisma-shadow` get a fresh in-memory database, so `prisma migrate dev` works while your app is connected. [Prisma setup and compatibility](./docs/prisma.md)

### Prisma 6

```env
DATABASE_URL="postgres://postgres@localhost:5432/postgres"
SHADOW_DATABASE_URL="postgres://postgres@localhost:5432/prisma-shadow"
```

```prisma
datasource db {
  provider          = "postgresql"
  url               = env("DATABASE_URL")
  shadowDatabaseUrl = env("SHADOW_DATABASE_URL")
}
```

URLs with `pgbouncer=true` and clients using `@prisma/adapter-pg` work too.

### Prisma 7

Put both URLs in `prisma.config.ts` and use the `pg` driver adapter in the client:

```ts
import { defineConfig, env } from 'prisma/config'

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: {
    url: env('DATABASE_URL'),
    shadowDatabaseUrl: env('SHADOW_DATABASE_URL'),
  },
})
```

```ts
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './generated/client'

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL })
})
```

### Prisma 8 (experimental)

The Prisma 8 release candidate is tested with `db init`, `db verify`, `migration plan`, `db migrate` and client queries. [Tested versions](./docs/prisma.md#tested-versions)

### Extensions

If your migrations run `CREATE EXTENSION pg_trgm`, start with `-x pg_trgm`. For `db push --force-reset` with trigram indexes in `schema.prisma`, also add `--auto-create-extension`. [When to use automatic creation](./docs/prisma.md#automatic-pg_trgm-creation)

### Transactions

All connections share one Postgres session, so while a transaction is open, other connections wait for it. Inside `prisma.$transaction`, use `tx` for every call, also in helpers and Prisma extensions. If your app calls the global client inside a transaction, start with `--borrow-ms 1000`. Borrowed queries then see the uncommitted data and roll back with it. [Borrowing](./docs/borrowing.md)

## Commands

`sidegres` alone runs `sidegres start`.

| Command | What it does |
| ------- | ------------ |
| `start` | Start the server in the foreground |
| `status [--json]` | Show the running server, its connections and the lock holder |
| `stop` | Stop the running server and wait for it |
| `export <file>` | Write the database to `.sql` or `.tgz`, or a delta with `--since` |
| `import <file>` | Load SQL, a PostgreSQL `.dump`, a `.tgz` or a delta |
| `snapshot save\|list\|restore\|delete <name>` | Save and restore named full copies |
| `capture start\|stop [file]\|status` | Record the rows that change and write them as a delta |
| `reset [--to <snapshot>]` | Empty the database, or restore a snapshot |
| `upgrade` | Convert a data directory from an older Postgres major |
| `seed run\|refresh\|reset\|undo\|verify\|status\|prune` | Fill the database with test data, see [Seed](#seed) |

The [CLI reference](./docs/cli.md) lists every flag, all settings, the interactive keys and the exit codes.

## Configuration

Settings come from flags, `SIDEGRES_*` environment variables and `sidegres.config.ts`, in that order of precedence. All keys are optional:

```ts
// sidegres.config.ts
import { defineConfig } from '@sidebase/sidegres'

export default defineConfig({
  port: 5432,
  extensions: ['pg_trgm', 'citext'],
  lockTimeoutMs: 30_000,
  prisma: {
    shadowDatabase: 'prisma-shadow',
    borrowAfterMs: 1000,
  },
  delta: {
    excludeTables: ['audit_log']
  },
})
```

Importing `@sidebase/sidegres` in the config works with a global install too. A local install takes precedence. [All settings](./docs/cli.md#settings)

## Interactive keys

In a terminal, `start` shows a live status screen and reads single keys. `Enter` opens the action menu and `h` lists the keys. The most used ones are `e` export, `s` snapshot, `r` restore, `c` capture, `t` seed menu (with a seed configured), `p` psql and `q` quit. [All keys](./docs/cli.md#interactive-keys)

## Export, import and snapshots

```sh
sidegres export backup.sql
sidegres import backup.sql --replace
```

A `.sql` file holds plain `INSERT` statements, so it is portable and restores with plain `psql` too. A `.tgz` is a copy of the data directory. It is faster and complete, but only opens with the same Postgres major. `import --replace` builds a new database from the file, verifies it and swaps it in. If anything fails, your old data stays untouched. It also reads `pg_dump -Fc` archives, using `pg_restore` from your `PATH`.

Snapshots are named full copies:

```sh
sidegres snapshot save base
sidegres reset --to base --yes
```

To run your own `pg_dump` or `psql` against sidegres, use version 18 or newer.

### Capture and deltas

A capture records the rows that change from now on and writes only those to a SQL file:

```sh
sidegres capture start
# reproduce the bug in your app
sidegres capture stop ticket-42.sql
```

A colleague applies it on top of the same base data:

```sh
sidegres import ticket-42.sql --merge
```

`export --since <snapshot>` writes the same kind of delta without a running capture. A delta carries data only, so both sides need the same schema. [Deltas](./docs/deltas.md) covers conflicts, the file format and the limits.

## Seed

A seed fills the database with test data from a GitHub release, a local folder or your own code. With a seed configured, the first start seeds the empty database and later starts refresh stale data:

```ts
// sidegres.config.ts
import { defineConfig, githubRelease } from '@sidebase/sidegres'

export default defineConfig({
  seed: githubRelease('acme/app-testdata', {
    after: 'pnpm prisma migrate deploy',
  }),
})
```

```sh
sidegres seed            # seed again, the old data is kept as @pre-seed (not on memory servers)
sidegres seed undo       # go back to @pre-seed
sidegres seed status
```

sidegres applies the seed files, verifies them, then runs `after`, here for the migrations that are newer than the seed. Private repositories download through the GitHub CLI. [Seeding](./docs/seed.md)

## Upgrade

A data directory only opens with the Postgres major that created it. When a new sidegres version moves to a new Postgres major, `start` refuses the old directory with `PG_MAJOR_MISMATCH`. Stop the server, then run:

```sh
sidegres upgrade
```

It converts the data with the old PGlite, compares table names and row counts, and keeps the original as a backup. It needs network access to install the old PGlite, and for Postgres 16 also `pg_dump` 16 or newer on your `PATH`. [Upgrade details](./docs/cli.md#upgrade)

## Programmatic API

Start the same server from code. An in-memory server on a random port works well for tests:

```ts
import { createServer } from '@sidebase/sidegres'

const server = await createServer({ port: 0, dataDir: 'memory://' })
process.env.DATABASE_URL = server.url

const result = await server.transfer.export({ file: 'seed.sql' })
console.log(result.tableCount, result.rowCount)

await server.close()
```

Run that process with a larger V8 stack (`node --stack-size=4000`, or `execArgv: ['--stack-size=4000']` for Vitest's `forks` pool). With Node's default stack, deep recursion such as a recursive SQL function ends the engine instead of failing with `54001`. The `sidegres` CLI sets this itself.

[Programmatic API](./docs/api.md) lists every option and the server object.

## More

- [Seeding](./docs/seed.md)
- [Differences from a real Postgres](./docs/differences.md)
- [Compare local Postgres tools](./docs/comparison.md)
- [Benchmarks](./docs/benchmarks.md)
- [Contributing](./.github/CONTRIBUTING.md)

## License

[MIT](./LICENSE)
