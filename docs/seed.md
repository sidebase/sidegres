# Seeding

A seed fills the database with test data: on the first start, again on request, and moved forward in time so that "today" views are never empty. Sidegres downloads the seed once into a per-user cache, builds the database beside the live one, swaps it in and keeps the result as the snapshot `@seed`.

The first part of this page is for consumers (apps that use a seed). [For seed maintainers](#for-seed-maintainers) describes the `manifest.json` contract a seed repository ships.

## Quick start

Add `seed` to `sidegres.config.ts`:

```ts
// sidegres.config.ts
import { defineConfig, githubRelease } from '@sidebase/sidegres'

export default defineConfig({
  extensions: ['pg_trgm'],
  seed: githubRelease('acme/app-testdata', {
    after: 'pnpm prisma migrate deploy',
  }),
})
```

Start as usual. An empty database is seeded before the server listens:

```sh
sidegres
```

```
  seed        acme/app-testdata v2026.12.02-28e8e01
```

Later, from another shell or with the key `t` in the running terminal:

```sh
sidegres seed            # seed again (asks before replacing data)
sidegres seed refresh    # move the data to the current week
sidegres seed reset      # back to the seeded state
sidegres seed undo       # back to the data from before the last seed
sidegres seed status     # what is seeded, stale, newer, how much disk
```

### Sources

| Source | Use it for |
| ------ | ---------- |
| `githubRelease('acme/app-testdata', { version })` | Release assets of a GitHub repository. `version` is `'latest'` (default) or a release tag |
| `localDir('../app-testdata/dist')` | A folder with a `manifest.json`, e.g. a sibling checkout or a seed kept in your repository. A relative path resolves against the config file's folder (`process.cwd()` for the API). No release, no checksums needed |
| `defineSeed({ … })` | Anything else: your own `resolve` and `apply` hooks (see [Custom seeds](#custom-seeds)) |

`githubRelease` and `localDir` take the same options:

| Option | Default | Meaning |
| ------ | ------- | ------- |
| `params` | `{}` | Values for the seed's params, keyed by the manifest param name (`'demo.target_date': '2026-06-01'`). `null` keeps a param unset, see [Params](#params-and---set) |
| `auto` | `'refresh'` | What happens at start, see [Automatic action](#automatic-action-at-start) |
| `after` | none | Command or function that runs against the new database after verify, before the swap, see [`after`](#after) |
| `verifyOnSeed` | `true` when the seed has a verify step | Checks run after the seed files, before `after`. Failing checks fail the seed (no swap, `after` does not run). `sidegres seed --no-verify` skips them once |
| `hookTimeoutMs` | 30 minutes | Fail the seed when one call of `resolve`, `apply`, `refresh`, `isStale` or `verify` takes longer (at most 2147483647). Checked between statements: a single statement that never ends is not interrupted, see the [checklist](#checklist) |
| `afterTimeoutMs` | off | Kill `after` and fail the seed after this many milliseconds (at most 2147483647, about 24.8 days). Without it, `after` may run as long as it needs; Ctrl+C stops it. Set it in `defineSeed`, `localDir` or `githubRelease` for unattended runs (CI) |

## Automatic action at start

`start` (and `createServer`) decide before listening:

| Database | `auto: 'refresh'` (default) | `auto: 'if-empty'` | `auto: false` |
| -------- | --------------------------- | ------------------ | ------------- |
| empty (no user-created objects: schemas besides `public`, tables, views, sequences, functions, types, collations, operators and operator classes or families, text search objects, conversions, extended statistics, event triggers, foreign data wrappers and servers, publications, large objects; extension members and Sidegres' own pg_trgm policy objects do not count) | full seed | full seed | nothing |
| seeded, data stale or a refresh param changed | refresh | nothing (banner: `stale (auto off)`) | nothing |
| seeded, a non-refresh param changed | hint `seed params changed (…); run sidegres seed to apply` | same | nothing |
| seeded from another source or pinned version | hint `run sidegres seed to switch` | same | nothing |
| data that did not come from a seed (also user objects without tables) | asks on a terminal (`y` replaces them, kept as `@pre-seed`; Enter keeps them); without a terminal logs `seed skipped: database is not empty` | same | nothing |

A busy port fails with `PORT_IN_USE` before any seed work. A seed or refresh that fails at start never stops the server: the error is logged, the banner says `failed, see log` or `refresh failed, see log`, and the server listens on the unchanged data. The next start tries again.

Override the action per start:

- `--no-seed` turns it off.
- `SIDEGRES_SEED_AUTO` (`false`, `if-empty`, `refresh`) wins over `seed.auto`.
- `--seed` turns it back on: it uses `SIDEGRES_SEED_AUTO` if set and not `false`, else `seed.auto` if not `false`, else `refresh`.

## Params and `--set`

A seed declares runtime params in its manifest, for example `demo.target_date`. Each param is a Postgres custom setting that the seed SQL reads with `current_setting`. Values come from, in order (later wins):

1. the manifest `default`
2. the config `params`
3. `--set key=value` on `sidegres seed` or `sidegres seed refresh` (repeatable)

```sh
sidegres seed refresh --set demo.target_date=2026-06-01
```

- `--set` values are strings, checked against the param `type` (`string`, `date` as `YYYY-MM-DD`, `number`, `boolean`). An unknown key (from `--set` or from `paramValues` in the config) fails with `SEED_PARAM_INVALID` and lists the known ones.
- `seed refresh --set` accepts only refresh params (`refresh: true` in the manifest). Any other param fails with `SEED_PARAM_INVALID` (`not a refresh param`), even with its current value, and needs a full `sidegres seed --set …`.
- A `--set` value stays in force across starts, refreshes and later seeds until the config value for that key changes.
- `--set key=` uses the manifest default (ignoring the config value) until the config value for that key changes. Like any `--set` value, it is stored as an override. Only the CLI turns `key=` into "unset": through the API and control requests `''` is a value and `null` unsets.
- An explicit `null` in the config (`params: { 'demo.target_date': null }`) keeps the param unset and skips the manifest default. The seed SQL then uses its own fallback (for a target date usually the current week).

`sidegres seed status` lists every param with its value, `(default)` for unset ones.

## `after`

`after` runs once per seed against the staged database, after the seed files and verify, before the swap. Typical use: apply the migrations that are newer than the seed. Verify is written for the release schema and runs before `after`, so a checkout with newer migrations (even ones with older timestamps, merged late) still seeds. A failing verify stops the seed before `after` runs. A refresh runs later on the live data that `after` already migrated; if it fails there, the seed menu (`t`, then `f` or `d`) offers "Seed again with these values", which rebuilds from the cached release. When `after` changed the schema the release's SQL expects, that would fail the same way: see [Release older than the migrations](#release-older-than-the-migrations).

- A string runs in a shell, an array runs without a shell (`['pnpm', 'prisma', 'migrate', 'deploy']`); its first entry must not be empty, later ones may be (`''` passes an empty argument). The working directory is the config file's folder. For another folder prefer `cd ../app && pnpm prisma migrate deploy` over `pnpm --dir ../app …`, which fails under `sh -c` on some setups.
- The environment gets `DATABASE_URL`, `DIRECT_DATABASE_URL` and `SIDEGRES_SEED_URL` (all the temporary server's URL) and `SIDEGRES_SEED=1`.
- A function receives `{ url, dir, params, signal }`.
- With `autoCreateExtension`, the staged database already has the pg_trgm policy while `after` runs: `pg_trgm` is installed in `public`, and a dropped and recreated `public` gets it back.
- The seed result and error messages name only the executable (`pnpm` for `pnpm prisma migrate deploy`, leading `NAME=value` assignments skipped) or `function`, never the arguments, which may hold secrets. The debug log of the output is unchanged.
- A nonzero exit fails the seed with `SEED_FAILED` and the last lines of output. The live data stays unchanged. Terminal output and the debug log show control characters in that output as `\uXXXX`; the error details keep it raw.
- Against a running server, `after` runs in the server process, with its environment, not in the shell that ran `sidegres seed`.
- `after` gets Sidegres' environment only. A tool that needs its own variables (e.g. Prisma engine paths set by direnv or a Nix shell) needs them in the environment Sidegres was started from, or set in the command.
- Ctrl+C, an abort or `afterTimeoutMs` stops the whole `after` process tree. Ctrl+C (or another signal) during the startup seed of `sidegres start` exits with 128 + the signal number (130 for Ctrl+C) and never listens. If the Sidegres process itself is killed hard (SIGKILL) while `after` runs, the detached `after` command keeps running until it notices that its temporary database is gone (its connection fails) or exits on its own. The next start cleans up the staged database.

### Release older than the migrations

Sidegres compares the user tables and their columns (with types) before and after `after`, without the tables deltas leave out (`_prisma_migrations`, `prisma_contract.*`, `delta.excludeTables`). When `after` changed them, the seed result says `after  changed the schema (refresh/verify of this release may fail)`, and the seed state remembers it. A later refresh or `sidegres seed verify` (seed menu `v`) runs the release's SQL on that migrated schema. If it then fails on a missing table, column, function, type or schema (SQLSTATE `42P01`, `42703`, `42883`, `42704` or `3F000`), it fails with `SEED_SCHEMA_CHANGED` (exit 20) instead of `SEED_FAILED`: the release is older than your migrations. Seeding the same release again would fail the same way, so neither the hint nor the refresh fallback in the seed menu offers it; seed a newer release. The data stays as it was: unchanged after a refresh or verify, `@seed` without refresh after a reset (`details: { phase: 'reset-refresh', restored: true }`).

Without that change (or with a seed state from an older Sidegres), such errors stay `SEED_FAILED`. A migration applied outside `after` is not seen.

## Snapshots and undo

- `@seed`: the database right after each seed. `sidegres seed reset` restores it and refreshes it if it is stale. Without that refresh, the shown params go back to the ones `@seed` was taken with; `--set` overrides stay in force. If that refresh fails, the data stays `@seed` without refresh, and the error says so: `SEED_FAILED` with `details: { phase: 'reset-refresh', restored: true }` (message `@seed was restored; the follow-up refresh failed …`). Run `sidegres seed refresh` once the cause is fixed. Once `@seed` is restored, cancelling the reset no longer stops it: the staleness check and the refresh finish. Shutting the server down still stops these two hooks, so a hanging hook cannot block shutdown; the reset then fails with `ABORTED` and `details: { phase: 'reset-refresh', restored: true }`, and the data is `@seed` without refresh.
- A refresh whose SQL committed but whose seed state could not be saved fails with `SEED_FAILED`, `details: { phase: 'refresh-state', applied: true }` (message `The refresh was applied, but the seed state could not be saved: …`); after a reset the details also say `restored: true`. The CLI hint then says `the refresh was applied; its seed state could not be saved`, not that the data is unchanged.
- `@pre-seed`: the data a seed replaced. `sidegres seed undo` restores it and removes the seed state, since the data no longer comes from the seed.
- Before the swap, each seed saves the complete new `@pre-seed` under its own name `@pre-seed.next-<id>` (8 hex digits); once the swap has committed it replaces `@pre-seed`. A failed or cancelled seed removes only its own staged snapshot and keeps the previous `@pre-seed`. If replacing fails after the swap, the seed still succeeds without undo: the old `@pre-seed` is removed, the staged snapshot stays as a recovery snapshot, and a warning names it (`sidegres snapshot restore @pre-seed.next-<id>`). Later seeds never touch an earlier recovery snapshot. `@pre-seed.next-<id>` names are reserved: you can restore or delete them (`sidegres snapshot delete @pre-seed.next-<id>`) but not save under them. Cancelling after the swap no longer stops the seed; `@seed` and the seed state are still saved. Shutting the server down (`close()`, `sidegres stop`, Ctrl+C) stops a seed before its swap; after the swap it waits until `@pre-seed`, `@seed` and the seed state are published.
- Both are overwritten in place by the next seed, appear in `sidegres snapshot list` with the origin `seed`, and work with `export --since @seed` (only the changes since the seed).

An `import --replace` (or a `.tgz` import), `snapshot restore` or `reset` replaces the data outside the seed. The seed state stays, but status shows `not seeded (data replaced)`: a start no longer refreshes on its own, and `seed refresh` and `seed verify` fail with `SEED_NOT_SEEDED` (exit 8). `sidegres seed` or `sidegres seed reset` (back to `@seed`) makes the data a seed again.

Replacing data always asks first: `sidegres seed`, `seed reset` and `seed undo` take `--yes` for scripts. The seed question names the tables and rows, or says `no tables but other objects (…)` when the database holds only other objects. Without a terminal and without `--yes` they fail with `USAGE` (exit 2). Without a terminal, `sidegres seed` checks this before it resolves or downloads the source, so an unreachable source does not change the exit code. On a terminal the question still names the resolved version. Tables that appear during the build still need consent before the swap. The new database is built while clients keep working on the old one; only the swap disconnects them.

## Cache and disk

Downloaded releases live in one cache per user, shared by all projects:

| Platform | Default location (`SIDEGRES_SEED_CACHE_DIR` wins over all) |
| -------- | ---------------- |
| any, with `XDG_CACHE_HOME` set | `$XDG_CACHE_HOME/sidegres/seeds` |
| Linux | `~/.cache/sidegres/seeds` |
| macOS | `~/Library/Caches/sidegres/seeds` |
| Windows | `%LOCALAPPDATA%\sidegres\seeds` |

After each resolve the cache keeps at most two releases per source, drops entries unused for 30 days and then removes the least recently used ones while it is larger than 2 GB. `sidegres seed prune` applies these rules now; `--all` empties the cache but keeps downloads still in progress. A release whose files together are larger than the size cap fails with `SEED_FAILED` before its files are downloaded, and a download that sends more bytes than the release declares is stopped. Eviction is always safe: each project keeps its `@seed` and small copies of the refresh, verify and manifest files in `.sidegres/seed/`, so a missing cache entry only means a new download on the next full seed.

| Environment | Default | Meaning |
| ----------- | ------- | ------- |
| `SIDEGRES_SEED_AUTO` | `seed.auto` | Automatic action at start: `false`, `if-empty`, `refresh` |
| `SIDEGRES_SEED_CACHE_DIR` | see above | Cache location. A relative path resolves against each process's working directory, and a server and a CLI command may differ; use an absolute path |
| `SIDEGRES_SEED_CACHE_MAX` | `2GB` | Size cap: bytes or `<n>KB`, `<n>MB`, `<n>GB`; `0` = no cap. A positive value below one byte or above `Number.MAX_SAFE_INTEGER` bytes is refused |
| `SIDEGRES_SEED_CACHE_MAX_AGE_DAYS` | `30` | Drop entries unused for this many days |
| `SIDEGRES_SEED_UPDATE_CHECK` | on | `0` turns the background check for newer releases off. It is also off when `CI` is set |

The update check asks GitHub at most once a day per source, after the server listens; a failed check counts too, so an outage does not cause a request on every start. When a newer release exists, the banner and `seed status` show it, and the log says `seed: newer release … available (t then s)`. A config that pins `version` gets no log line. `sidegres seed` without `--tag` checks GitHub every time when the config uses `version: 'latest'`; a pinned tag (config or `--tag`) resolves from the cache without network once cached. `--tag latest` names the release tagged `latest`, not the newest release; only the config value `'latest'` (or no `version`) follows the newest release. An empty `--tag ''` fails with `USAGE` (exit 2) instead of falling back to the configured version.

## Offline and private repositories

- Sidegres tries the GitHub API anonymously first. For a private repository (or when rate-limited) it uses the GitHub CLI: install `gh` and run `gh auth login`. Sidegres never reads or stores a token.
- When GitHub is unreachable or answers HTTP 5xx, `gh` sends no data for 30 s, `gh` is missing, or `gh` is not logged in, Sidegres uses the release the tag `latest` last resolved to, if cached, else the newest cached release of the source, and warns `seed source unreachable, using cached <tag>`. A pinned `version` must be in the cache exactly. Without a cached release the seed fails with `SEED_SOURCE_UNAVAILABLE` (exit 19); at start the server still listens.

## Memory servers

With `--memory` (or `dataDir: 'memory://'`) every start is an empty database, so it is seeded from the cache (no download once cached). There are no `@seed` or `@pre-seed` snapshots and no state on disk; `sidegres seed reset` runs the seed again. Re-seed questions say the current data is lost instead of promising `@pre-seed`.

```ts
import { createServer, githubRelease } from '@sidebase/sidegres'

const server = await createServer({
  dataDir: 'memory://',
  port: 0,
  seed: githubRelease('acme/app-testdata')
})
// resolves after the seed is ready
```

## Interactive menu

In a running `sidegres start` terminal, `t` opens the seed menu: the seed state as its header, then `s` seed again, `f` refresh, `d` refresh with other values, `r` reset to `@seed`, `u` undo the last seed and `v` verify. Actions that cannot run are dimmed with the reason. `s`, `r` and `u` ask first. While an action runs, its progress appears on one line and the shortcuts are off until it ends; Ctrl+C still quits. Esc at home shows the start screen with the current status, including a running seed operation as `seeding`. See [Seed menu](./cli.md#seed-menu-key-t).

## Custom seeds

`defineSeed` takes your own hooks. `resolve` returns a directory, `apply` builds the database on the staged instance:

```ts
import { fileURLToPath } from 'node:url'
import { defineConfig, defineSeed } from '@sidebase/sidegres'
import { z } from 'zod'

const dir = fileURLToPath(new URL('./testdata', import.meta.url))

export default defineConfig({
  seed: defineSeed({
    label: 'acme/app-testdata (local build)',
    params: z.object({
      'demo.target_date': z.string().optional()
    }),
    refreshOn: ['demo.target_date'],
    async resolve() {
      return { dir, version: 'local' }
    },
    async apply({ db, params }) {
      await db.import('structure.sql', { mode: 'replace' })
      await db.import('data.sql', {
        mode: 'merge',
        settings: toSettings(params)
      })
    },
    async refresh({ db, params }) {
      await db.import(`${dir}/refresh.sql`, {
        settings: toSettings(params)
      })
    },
  }),
})

function toSettings(params: { 'demo.target_date'?: string }) {
  return params['demo.target_date'] === undefined
    ? {}
    : { 'demo.target_date': params['demo.target_date'] }
}
```

- `params` is any [Standard Schema](https://standardschema.dev) object (zod, valibot, arktype). `--set` values arrive as strings, so use coercing types such as `z.coerce.number()`. `--set key=` unsets the param (the schema default applies), as for manifest seeds. For a schema with a `shape` (`z.object`), a `--set` key that is neither a `shape` key nor in `paramValues` fails with `SEED_PARAM_INVALID` and is not stored. A schema without a `shape` (`z.record`, a `.transform()` pipe, another library) gets every key and decides itself. The schema must keep its key names: it may transform values (coerce, default, normalize), but not rename keys. `refreshOn`, `seed refresh --set`, `seed status` and the refresh form all use these names, and a refresh refuses every supplied key outside `refreshOn`, even with an unchanged value. A schema that renames keys is not supported. The schema output is stored as JSON, so every value must read back unchanged; an explicit `null` and an absent key count as different values when deciding whether the params changed: a `Date`, `bigint`, `Map` or `NaN` fails with `SEED_PARAM_INVALID`.
- Optional hooks: `refresh` (all its `db` calls run in one transaction; a throw rolls them all back, after calls still running have finished; calls made after the hook returned are refused), `isStale` (returns `true` when a refresh is needed; read-only), `verify` (returns `{ id, title, ok }[]`; read-only on the live database; gets the params the live data was built with, not pending config changes). Without `isStale` (as in the example above), a start never refreshes stale data on its own; only a changed refresh param triggers a refresh. `isStale` gets the params a refresh would apply: a pending change to a non-refresh param keeps its seeded value. In every hook, the `db` calls still queued finish before the next phase starts, and calls made after the hook settled are refused.
- `db.import(file, { mode, settings })` runs a SQL file in one transaction (the file's own `BEGIN`/`COMMIT` are dropped). `mode: 'replace'` is only valid as the first call on the staged instance. Relative files resolve against the hook's `dir`: the resolved directory in `apply`, but `.sidegres/seed/files/` in `refresh`, `isStale` and `verify` on the live database, so custom hooks there use absolute paths.
- `db.exec(sql, { settings })` and `db.query(sql, params, { settings })` wrap the SQL in one transaction when `settings` is given, so the SQL must not contain its own `BEGIN` or `COMMIT`. SQL with `BEGIN`, `COMMIT`, `ROLLBACK` or `PREPARE TRANSACTION` fails before it runs: with `SEED_FAILED` in `refresh`, with `USAGE` in `isStale` and `verify`. Parallel calls run one at a time in call order. `readOnly: true` runs it inside `BEGIN READ ONLY … ROLLBACK`; in `refresh` it fails with `USAGE`, because one statement cannot be read-only inside the writable refresh transaction (`isStale` and `verify` are read-only anyway).
- Settings are set with `set_config(name, value, true)` and end with the transaction. Each call is followed by a session reset. Only custom settings with a prefix (`demo.target_date`) are accepted, in `import`, `exec` and `query` alike; another name fails with `USAGE` before the SQL runs; put built-in settings such as `SET LOCAL session_replication_role = replica` in the SQL file.

## For seed maintainers

A seed release (or folder) contains `manifest.json` and the SQL files it names. Sidegres reads the manifest loosely: unknown keys are allowed and ignored. A manifest larger than 1 MB is refused (`SEED_MANIFEST_INVALID`), before download for a release. It needs:

| Field | Required | Meaning |
| ----- | -------- | ------- |
| `assets` | release: yes; folder: no | `{ name, bytes, sha256 }[]`. In a release every file named in `sidegres` must be listed; `sha256` is 64 lowercase hex digits and is checked after download. In a folder only listed files are checked |
| `version` | no | Label for folder seeds (non-empty; default `local`); a release always uses its tag |
| `sidegres` | yes | The contract below |

### The `sidegres` key

```json
{
  "sidegres": {
    "contract": 1,
    "requires": { "extensions": ["pg_trgm"], "pgMajor": 16 },
    "steps": [
      { "file": "structure.sql", "mode": "replace" },
      { "file": "data.sql", "mode": "merge" }
    ],
    "refresh": { "file": "refresh.sql" },
    "stale": { "query": "SELECT (SELECT value::date FROM demo.meta WHERE key = 'anchor_date') <> date_trunc('week', coalesce(nullif(current_setting('demo.target_date', true), '')::date, current_date))::date" },
    "verify": { "file": "verify.sql" },
    "params": {
      "demo.target_date": { "type": "date", "refresh": true, "description": "Monday of the week the data is shifted to; default current week" }
    }
  }
}
```

| Field | Required | Meaning |
| ----- | -------- | ------- |
| `contract` | yes | `1`. Another value fails with `SEED_MANIFEST_INVALID` and a hint to update Sidegres |
| `requires.extensions` | no | Extensions the server must load (`-x`); names match `^[a-z_][a-z0-9_]*$`. Missing ones fail with `SEED_REQUIREMENT_MISSING` |
| `requires.pgMajor` | no | Oldest Postgres major the SQL supports |
| `steps` | yes, at least one | `{ file, mode }[]`, applied in order on a fresh staged database. The first `mode` must be `replace`; every later step must be `merge`, otherwise the manifest fails with `SEED_MANIFEST_INVALID` naming the step index. Each step runs in one transaction with all params set |
| `refresh` | no | `{ file }`: moves a live database forward in time, in one transaction |
| `stale` | no | `{ query }`: one row, one boolean column; `true` means a refresh is needed |
| `verify` | no | `{ file }`: checks that run read-only after each seed and with `sidegres seed verify` |
| `params` | no | Runtime params, see below |

File names are plain names (`^[A-Za-z0-9._-]+$`), relative to the manifest. In a folder, `manifest.json`, each named file and each listed asset may be symlinks, but they must resolve to a regular file inside the folder; anything else fails with `SEED_MANIFEST_INVALID` before it is read. A verify file is rejected as soon as a second statement appears. A file may start with its own `BEGIN` / `SET LOCAL …` / `COMMIT`; Sidegres runs every file in one transaction and drops its `BEGIN` and `COMMIT`. A session-level `SET` (such as `search_path` in a `pg_dump` file) does not leak into the next step.

### Params

| Field | Required | Meaning |
| ----- | -------- | ------- |
| key | | A Postgres custom setting with a prefix: `^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)+$`, e.g. `demo.target_date`. Every dot-separated part starts with a letter or `_` |
| `type` | yes | `string`, `date` (`YYYY-MM-DD`, year 0001 or later), `number` or `boolean` |
| `default` | no | Value of that type. Absent or `null`: the setting is not set and the SQL uses its own fallback |
| `refresh` | no | `true` when a change only needs a refresh, not a full seed |
| `description` | no | For readers of the manifest; Sidegres does not show it |

Sidegres sets each param with `set_config(key, value, true)` at the start of each step, the refresh, the stale query and verify. Unset params are not set at all.

**Read params with `nullif(current_setting('x.y', true), '')`.** After a transaction-local `set_config`, Postgres reads a param back as `''` (not `NULL`) in later statements of the same session, even in transactions that never set it. `current_setting('demo.target_date', true)` alone can therefore return `''`, and `''::date` fails. Use this form everywhere, including the stale query:

```sql
coalesce(nullif(current_setting('demo.target_date', true), '')::date, current_date)
```

### Stale query

Template:

```sql
SELECT (SELECT value::date FROM demo.meta WHERE key = 'anchor_date')
  <> date_trunc('week', coalesce(nullif(current_setting('demo.target_date', true), '')::date, current_date))::date
```

- It runs read-only with the params set, at start (`auto: 'refresh'`), after a seed and for `seed status`. A running server checks a cached answer again after 60 seconds, so status shows `stale yes` soon after the week rolls over; it refreshes on the next start or with `t` then `f`.
- Compute the target exactly like the refresh file, in the same time zone. If the refresh uses another zone than the query, refreshes start one day early or late.
- Store the date the data was shifted to (here `demo.meta.anchor_date`) and update it in the refresh file, so the query can compare.

### Refresh

- Must be idempotent: running it twice for the same target leaves the same data. Sidegres runs it on every stale start and whenever the user asks.
- Runs on the live database, which may hold app changes and newer migrations. It should tolerate foreign-key rechecks on rows the app changed, for example with `SET LOCAL session_replication_role = replica` at the top when it only shifts dates.
- A failing refresh rolls back; the server keeps the stale data and tries again on the next start.

```sql
BEGIN;
SET LOCAL session_replication_role = replica;

WITH target AS (
  SELECT date_trunc('week', coalesce(nullif(current_setting('demo.target_date', true), '')::date, current_date))::date AS monday
), anchor AS (
  SELECT value::date AS monday FROM demo.meta WHERE key = 'anchor_date'
)
UPDATE demo.item SET due = due + (target.monday - anchor.monday)
FROM target, anchor;

UPDATE demo.meta
SET value = date_trunc('week', coalesce(nullif(current_setting('demo.target_date', true), '')::date, current_date))::date::text
WHERE key = 'anchor_date';

COMMIT;
```

### Verify

- Exactly one statement (a `UNION ALL` of checks is fine), no `COPY`. It runs inside `BEGIN READ ONLY … ROLLBACK`.
- During a seed it runs right after the seed files, before `after`, so it is written for the release schema. Custom `defineSeed` verifies run at the same point.
- An SQL error in verify (for example a column that a later migration renamed) fails with `SEED_FAILED` (phase `verify`), during a seed and in `sidegres seed verify`. On live data that `after` migrated, the seed menu's verify then hints to seed again. When `after` changed the schema during the seed, `sidegres seed verify` fails with `SEED_SCHEMA_CHANGED` instead ([Release older than the migrations](#release-older-than-the-migrations)).
- Returns rows with the columns `id` (text or number), `title` (text) and `ok` (boolean). Any `ok = false` fails the seed before the swap and makes `sidegres seed verify` exit with `SEED_VERIFY_FAILED` (20).

```sql
SELECT 'anchor-monday' AS id, 'anchor date is a Monday' AS title, extract(isodow FROM value::date) = 1 AS ok
FROM demo.meta WHERE key = 'anchor_date'
UNION ALL
SELECT 'items', 'three items exist', count(*) = 3 FROM demo.item
ORDER BY id;
```

### Checklist

- [ ] `manifest.json` has `sidegres.contract: 1` and lists every referenced file in `assets` with its `sha256`.
- [ ] The first step is `replace`.
- [ ] Params use a prefix and are read with `nullif(current_setting(…, true), '')`.
- [ ] Refresh is idempotent and works on a database that received migrations after the seed.
- [ ] The stale query and the refresh compute the same target.
- [ ] Verify is one statement returning `id`, `title`, `ok`.
- [ ] Every step, the stale query and verify terminate quickly. A statement that never ends (an unbounded recursive query, `pg_sleep`) blocks the whole server, including `start --seed`, Ctrl+C and `hookTimeoutMs`, until it is killed with `kill -9`; see [Differences](./differences.md).
