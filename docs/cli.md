# CLI reference

`sidegres` without a command is `sidegres start`, so `sidegres --port 5433` works.

| Command | What it does |
| ------- | ------------ |
| `start` | Start the server in the foreground |
| `status [--json]` | Show the server holding the home directory: URLs, connections, lock holder, capture, snapshots. Exit 0 if running, 1 if not |
| `stop [--timeout <ms>]` | Ask the running server to shut down and wait for it (default 10000 ms) |
| `export <file>` | Write the database to `.sql` or `.tgz`, chosen by the extension or `--format sql\|tgz`. `--only-structure`, `--only-data`, `--since <baseline>` for a delta, `--force` to overwrite |
| `import <file>` | Load SQL, a PostgreSQL `.dump`, a `.tgz` or a delta. `--replace` builds a new database and swaps it in. `--merge` applies SQL, a `.dump` or a delta in one transaction on the current data. Deltas support `--on-conflict error\|update\|skip` and `--strict`. SQL files and dumps take `--set <key=value>` (repeatable) for custom settings that exist only during the import, e.g. `--set demo.target_date=2026-01-31`; read them with `current_setting('demo.target_date', true)`. A running server older than this CLI refuses `--set` with `CONTROL_VERSION` (restart it) instead of importing without the settings. |
| `snapshot save\|list\|restore\|delete <name>` | Named full copies in `.sidegres/snapshots/` |
| `capture start\|stop [file]\|status` | Record the rows that change from now on and write them as a delta |
| `reset [--to <snapshot>]` | Empty the database, or restore a snapshot. Asks first; `--yes` on scripts |
| `seed [run]` | Seed the database from the configured source. `--set <key=value>` (repeatable), `--tag <tag>`, `--no-verify`, `-y/--yes`, `--json`. See [Seed commands](#seed-commands) |
| `seed refresh\|reset\|undo\|verify\|status\|prune` | Refresh, restore `@seed`, restore `@pre-seed`, run the checks, show the state, clean the cache |
| `upgrade [--from-pglite <version>]` | Convert a data directory of an older Postgres major. Needs network access and a stopped server. Pass `-x <names>` for extensions used by the database |

In a terminal, `start` shows the logo when initializing a new database or after a 550 ms wait. The banner appears as soon as the server is ready; with the interactive keys it is the framed start screen (`┌ … └  Enter actions · h help · q quit`) with a status section after the URLs. At home it stays live: the status refreshes every second and log lines show in a log section below it (`… N earlier · g full log` when more arrived; `g` prints the last 1000). After an action, a resize or Ctrl+Z a new one prints; `l` prints one after clearing. The layout is picked once at start: a terminal under 16 rows gets the plain banner instead, and keeps it when it grows later (restart to get the framed screen). A long statement from a client blocks the process (PGlite runs on its event loop): the screen stands still until it ends, and keys typed meanwhile are dropped, with the warning `Input ignored while the database was busy`, so they cannot answer a prompt late. Turn the logo off with `--no-splash` or `SIDEGRES_NO_SPLASH=1`. Sidegres skips the logo in CI, with silent logging and when stdin or stdout is a pipe. Kitty, Ghostty and WezTerm can show the image. Inside tmux, the image requires `allow-passthrough`. `NO_COLOR` selects the text version.

Transfer commands (`export`, `import`, `snapshot`, `capture`, `reset`) use the server holding the selected home. Without a port selector, they can also work offline. For a server started with `--memory`, use the port it printed at startup. Without a server, `import` creates a new database only at an explicit `--dir` or `--data-dir`; in a home without a database it fails with `NOT_RUNNING`, like `export`. For a server started with a custom on-disk home, pass its `--dir` or use the same project config. An address from `--port` or `SIDEGRES_PORT` must be positive and match the running server. `upgrade` selects its offline home and data directory independently of `SIDEGRES_PORT`. Ctrl+C on a transfer command against a running server cancels the operation while it still waits for the database lock; once it holds the lock, the server finishes it.

Restore confirmations apply to the snapshot shown at the prompt. If it changes before restoration, review the new snapshot and run the command again.

PostgreSQL `.dump` imports require a `pg_restore` that can read the archive. Install it on the `PATH` of the process hosting the import. For an online import, that is the running Sidegres server. Sidegres converts the archive to SQL in a temporary directory and skips source ownership and grants.

```sh
sidegres status
```

```
sidegres 0.1.0 running  ·  pid 2879996  ·  up 8s

  DATABASE_URL         postgres://postgres@localhost:5432/postgres
  SHADOW_DATABASE_URL  postgres://postgres@localhost:5432/prisma-shadow

  listening  127.0.0.1:5432, [::1]:5432
  lock       free
  capture    none
  snapshots  none

  connections (0)
```

## Settings

A flag wins over the environment, the environment over the config file, the config file over the default. Empty environment values count as unset. `NO_COLOR` turns off colours.

| Flag | Environment | Config key | Default | Meaning |
| ---- | ----------- | ---------- | ------- | ------- |
| `--dir <path>` | `SIDEGRES_DIR` | `dir` | `./.sidegres` | Home directory: data, snapshots, lock file |
| `--data-dir <path>` | `SIDEGRES_DATA_DIR` | `dataDir` | `<dir>/data` | Postgres data directory. `memory://` keeps it in memory. If set without `--dir`, the home directory is `<data-dir>.sidegres` |
| `--memory` | | | off | Same as `--data-dir memory://` |
| `--config <path>` | `SIDEGRES_CONFIG` | | `./sidegres.config.{ts,mjs,js}` | Config file |
| `-p`, `--port <n>` | `SIDEGRES_PORT` | `port` | `5432` | `0` picks a free port on `start`. Use a positive port to address a running server |
| `--host <addr>[,<addr>]` | `SIDEGRES_HOST` | `hosts` | `127.0.0.1,::1` | Addresses to listen on, e.g. `0.0.0.0` to reach it from containers. No password, so only on a trusted network |
| `-x`, `--extension <names>` | `SIDEGRES_EXTENSIONS` | `extensions` | none | Comma-separated, see [Extensions](#extensions) |
| `--auto-create-extension` | `SIDEGRES_AUTO_CREATE_EXTENSION` | `autoCreateExtension` | off | Install `pg_trgm` in `public` at startup and when that schema is recreated. Requires `-x pg_trgm` |
| `--sync-commit` | `SIDEGRES_SYNC_COMMIT` | `syncCommit` | on for disk, off in memory | Write the WAL to the operating system before acknowledging each commit (no fsync). Use `--no-sync-commit` to opt out |
| `--borrow-ms <n>` | `SIDEGRES_TX_BORROW_MS` | `prisma.borrowAfterMs` | `0` (off) | Opt in to borrowing an idle open transaction after this many milliseconds |
| `--lock-timeout <ms>` | `SIDEGRES_LOCK_TIMEOUT` | `lockTimeoutMs` | `0` (off) | A connection that holds the database longer than this while others wait has its transaction rolled back and is closed. A statement already running finishes first |
| `--max-connections <n>` | `SIDEGRES_MAX_CONNECTIONS` | `maxConnections` | `100` | Clients past this many open connections get FATAL `53300` (`too many clients already`), like Postgres `max_connections`. Sockets that have not sent a startup packet yet do not count; they are dropped after 10 s, and at most twice this many may wait. Past that, new sockets get `53300` at once, so a flood of silent sockets can still block new clients for up to 10 s |
| `--shadow-database <name>` | `SIDEGRES_SHADOW_DATABASE` | `prisma.shadowDatabase` | `prisma-shadow` | Database name that gets a fresh in-memory instance per connection |
| | | `mainDatabaseAliases` | `[]` | Exact additional database names that address `postgres` |
| `--no-shadow` | | `prisma.shadowDatabase: false` | | Turn the shadow database off |
| `--health-file <path>` | `SIDEGRES_HEALTH_FILE` | `healthFile` | none | Creates an empty file once listening. Startup reports `FILE_EXISTS` if the path already exists. |
| `--seed`, `--no-seed` | `SIDEGRES_SEED_AUTO` (`false`, `if-empty`, `refresh`) | `seed.auto` | `refresh` | Automatic seed action at start, before the server listens. `--seed` turns a disabled action back on |
| | | `seed` | none | Seed source: `githubRelease`, `localDir` or `defineSeed`, see [Seed](./seed.md) |
| `--log-level <level>` | `SIDEGRES_LOG_LEVEL` | `logLevel` | `info` | `silent`, `error`, `warn`, `info`, `debug` |
| `--debug` | `SIDEGRES_DEBUG` | | off | Same as `--log-level debug` |
| `--no-interactive` | | | on for a TTY | Turn the key shortcuts off |
| `--no-splash` | `SIDEGRES_NO_SPLASH=1` | | on for first or slow TTY starts | Disable the boot splash. It appears when initializing a new database or after a 550 ms grace period, then closes when the server is ready. Requires an interactive terminal with alternate-screen support, logging enabled, and `CI` unset |
| `-y`, `--yes` | | | off | Skip confirmations |
| | | `delta.excludeTables` | | Tables left out of capture and deltas, as `table`, `schema.table` or `schema.*` |

The config file's `port` sets the listening port for `start`. For a running memory server, pass its port with `--port` or set `SIDEGRES_PORT`. For an on-disk server, run commands from the project or pass its `--dir`.

On disk, default commits survive a Sidegres process kill: the WAL reaches the operating system before the commit is acknowledged. They do not survive an operating system crash or power loss, because PGlite runs with `fsync=off` and its file layer cannot sync files to disk. With `--no-sync-commit`, Sidegres attempts to write pending WAL every second. An open transaction or a failed write can delay it, so there is no upper bound on the age of an acknowledged write that a process kill can lose in this mode.

Use a local filesystem that supports hard links for persistent data. Sidegres locks the canonical data path across different home directories and holds it until the database closes. If the engine fails to close, the lock stays with that process until it exits.

On POSIX systems, Sidegres creates new managed directories and backup files with owner-only permissions. Review access on any existing data directory you bring into Sidegres.

A config file is plain TypeScript or JavaScript. All keys are optional, and unknown keys fail validation. The `@sidebase/sidegres` import works with a global install too; a local install of the package takes precedence:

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

Loading an extension makes it available. Run `CREATE EXTENSION` in a migration, or opt in to [automatic creation for `pg_trgm`](./prisma.md#automatic-pg_trgm-creation).

## Interactive keys

On a terminal, `start` reads single keys. The start screen (version, data, listening addresses, settings, seed, URLs, then the current status: uptime, connections, and lock, capture, snapshots or a running seed operation when they apply) uses the same `│` frame as every action and ends with `└  Enter actions · h help · q quit`. At home it is the one live view: its status rows refresh in place every second, and log lines appear in its log section below the status (`HH:MM:SS level text`, the last lines that fit, at most 15, with `… N earlier · g full log` above them). After every action a new start screen follows the result, so home always ends with the live view; a resize or Ctrl+Z and back prints a new one below the old. On a terminal too short for a log section, log lines print below the start screen, and a new one follows once the log is quiet for 2 s, at most one every 10 s. `--no-interactive` and piped output keep the plain banner without the status. Everything prints below the output at the cursor; nothing switches to a full-screen view or clears the screen, except `l`.

| Key | Action |
| --- | ------ |
| `Enter` / `Space` | the action menu: every key below as a list |
| `e` | export the database to a `.sql` file; asks for the name (default `export-<timestamp>.sql` in the working directory) and before overwriting |
| `s` | save a snapshot; asks for the name (default `snap-<timestamp>`) and before overwriting |
| `r` | restore a snapshot: pick one from the list (newest first, latest preselected, `1` to `9` pick by number), then confirm |
| `c` | capture: start it (asks first), or while it runs `w` write the delta file (asks for the name; default `delta-<timestamp>.sql` in the working directory) or `k` keep capturing |
| `t` | seed menu, only with a configured seed: the seed state, then `s` seed again (asks), `f` refresh, `d` refresh with other values, `r` reset to `@seed` (asks), `u` undo the last seed (asks), `v` verify. Unavailable actions are dimmed with the reason |
| `d` | toggle debug logging in place: the status shows `logging debug`, and the log section a `debug logging on` or `off` line |
| `u` | show the connection URLs |
| `g` | show the recent log: the last 1000 log lines kept in memory, also those shown in the start screen's log section |
| `l` | clear the screen, then show the start screen (also Ctrl+L) |
| `p` | open `psql` on this server |
| `h` | show the key list |
| `q` | quit (also Ctrl+C); in a text field `q` is typed, and while an action runs only Ctrl+C quits |
| `Esc` | at home: a new start screen when something else is below the live view, otherwise nothing; in a menu or prompt: one level up |

Every menu works the same way: arrow keys and Enter pick the highlighted entry, the letter in front of an entry picks it directly, Esc goes back. After an action, the menu you started it from opens again: the action menu after its action, the seed menu after a seed action. Esc in the seed menu goes back to where you opened it; Esc in the action menu goes home. A key pressed at home returns home after its action.

Text prompts start empty and show the default; Enter on an empty field takes it. Esc cancels a prompt, a list or a question and ends the action with `<Action> cancelled`.

While an action runs, log output is held and the current step is shown on one line, including when the action waits for the database. Each action ends with one result block (`✓`, `✗` or `◇`), which counts held warnings and errors (`2 warnings, 1 error in the log below`). Back home, the held lines appear in the new start screen's log section; on a terminal too short for one, they print above it below `── log (n lines) ──`. While an action runs, the shortcuts (`q` included) are off until it ends; Ctrl+C still quits.

With debug logging, each connection logs one line when it connects (`[#1] connected · <application_name> · main`) and one per query with its duration and SQL (`[#1] 3ms SELECT …`, string literals shown as `'…'` and numbers as `?`, whitespace collapsed, cut at 100 characters); prepared statements are logged once per execute. The rest of the SQL text (identifiers, comments) appears as sent, in the terminal and the recent log.

Ctrl+Z suspends the process where the platform supports it. With `--no-interactive`, when stdin or stdout is not a terminal, or with `TERM=dumb` (no cursor control; one log line says so), the server prints plain logs.

## Upgrade

A data directory only opens with the Postgres major that created it. When sidegres updates PGlite to a new major, the old directory is refused at start with `PG_MAJOR_MISMATCH`. Stop the server, then run:

```sh
sidegres upgrade
```

```
upgraded Postgres 17 → 18 in 3s
  data        /home/you/app/.sidegres/data
  before      2 tables, 8 rows
  after       2 tables, 8 rows
  backup      /home/you/app/.sidegres/data-pg17-backup-2026-11-28T05-33-39-083Z/data

Delete the backup once the upgraded database works.
```

The upgrade installs the old PGlite in a temporary directory, dumps a copy of the old data, then checks the restored table names and row counts before publishing. It keeps the original at `data-pg<major>-backup-<timestamp>/data` inside a private directory. Older backups may contain the data directly at the printed path. If interrupted during publication, the next run recovers the complete database and keeps the backup if publication finished. The command needs network access to install the old version.

| Source | Created by | Local tools needed |
| ------ | ---------- | ------------------ |
| Postgres 17 | PGlite 0.3.x and 0.4.x | none: the old PGlite's WASM `pg_dump` reads it |
| Postgres 16 | PGlite 0.2.x | `pg_dump` 16 or newer on the `PATH`; it is checked before anything changes |
| other | | `--from-pglite <version>` names the PGlite version that created it |

For Postgres 16, a child process serves the old directory on loopback for the duration of the dump.

## Seed commands

`sidegres seed` without a sub-command is `sidegres seed run`. All seed commands except `prune` need a `seed` in the config. Like transfer commands, they use the running server for the selected home (address flags `--dir`, `--data-dir`, `--port`, `--config`) or work offline. Against a running server, the `after` command runs in the server process, and Ctrl+C exits the CLI with 130 while the server finishes the operation; offline, Ctrl+C aborts before the swap. [Seeding](./seed.md) explains the concepts.

| Command | Flags | What it does |
| ------- | ----- | ------------ |
| `seed [run]` | `--set <key=value>` (repeatable), `--tag <tag>`, `--no-verify`, `-y/--yes`, `--json` | Resolve the source (download into the cache if needed), build a new database beside the live one, run verify and then `after`, then swap it in. A non-empty database is kept as `@pre-seed`; the result is saved as `@seed` (memory servers keep neither, and the question says so). Asks first when the database has tables; without a terminal, pass `--yes`. `--tag` picks a release tag (`githubRelease` only) |
| `seed refresh` | `--set <key=value>` (refresh params only), `--json` | Run the refresh step on the live database in one transaction. No prompt. Fails with `USAGE` when the configured source differs from the seeded one (run `sidegres seed` to switch) |
| `seed reset` | `-y/--yes`, `--json` | Restore `@seed` (asks first), then refresh if stale. A memory server seeds again instead. Fails with `USAGE` after a source change, like `seed refresh` |
| `seed undo` | `-y/--yes`, `--json` | Restore `@pre-seed` (asks first) and remove the seed state |
| `seed verify` | `--json` | Run the verify checks read-only; print the failing ones |
| `seed status` | `--json` | Source, version, seed and refresh times, staleness, params, newer release, project and cache disk use. Never uses the network. Exit 0 also when not seeded |
| `seed prune` | `--all`, `--json` | Apply the cache limits now; `--all` empties the cache. Needs no config and no server; never touches project homes |

`--set` values are strings and are checked against the param type. A value stays in force until the config value for that key changes; `--set key=` uses the manifest default (ignoring the config value) until the config value for that key changes. An explicit `null` in the config keeps a param unset.

```
seeded acme/app-testdata v2026.12.02-28e8e01 in 41s
  tables      151
  rows        24,880
  after       pnpm prisma migrate deploy (2.1s)
  params      demo.target_date=(default)
  snapshot    @seed
  undo        sidegres seed undo
```

| Exit | Code | When |
| ---- | ---- | ---- |
| 1 | | A prompt was answered no (`cancelled`) |
| 2 | `SEED_NOT_CONFIGURED` | No `seed` in the config |
| 2 | `SEED_PARAM_INVALID` | Unknown key, wrong type, bad `--set` syntax, a non-refresh param on `seed refresh` |
| 2 | `SEED_REQUIREMENT_MISSING` | A required extension is not loaded; the message names `-x <ext>` |
| 2 | `SEED_DATA_PRESENT` | Data would be replaced without confirmation (API or control request without `confirm`) |
| 2 | `SEED_NO_REFRESH`, `SEED_NO_VERIFY` | The seed has no refresh or verify step |
| 2 | `USAGE` | Data would be replaced, no terminal and no `--yes`; `--tag` on a source without releases; an empty `--tag` |
| 3 | `HOME_IN_USE` | Offline, and another process holds the data |
| 8 | `SEED_NOT_SEEDED` | `refresh`, `reset` or `verify` before the first seed; `refresh` or `verify` after an import, snapshot restore or reset replaced the seeded data |
| 8 | `SNAPSHOT_NOT_FOUND` | No `@seed` for `reset`, no `@pre-seed` for `undo` |
| 10 | `BUSY` | Another seed or transfer runs |
| 19 | `SEED_SOURCE_UNAVAILABLE` | Network or `gh` failure and no cached release; the message says whether `gh` is missing or not logged in |
| 19 | `SEED_MANIFEST_INVALID` | Manifest missing or invalid, unknown contract, a file not listed in `assets` |
| 19 | `SEED_CHECKSUM_MISMATCH` | An asset's sha256 differs |
| 19 | `SEED_VERSION_MISMATCH` | The seed changed while waiting for confirmation |
| 20 | `SEED_FAILED` | A step, `after`, the refresh or a verify query failed; live data unchanged |
| 20 | `SEED_VERIFY_FAILED` | A verify check returned `ok = false`; live data unchanged |
| 20 | `SEED_HOOK_TIMEOUT` | A seed hook (`resolve`, `apply`, `verify`, `refresh`, `isStale`) did not finish within `hookTimeoutMs`; live data unchanged (after a reset: `@seed` without refresh) |
| 20 | `SEED_SCHEMA_CHANGED` | A refresh or verify query of the release found a table, column, function, type or schema missing that `after` changed during the seed; use a newer release. Live data unchanged (after a reset: `@seed` without refresh) |

`start` takes `--seed` / `--no-seed` for the automatic action at start, see [Settings](#settings).

## Seed menu (key `t`)

With a configured seed, `start` on a terminal opens the seed menu on `t` (or from the action menu). The seed state is its header; actions that cannot run are dimmed with the reason:

```
◆  Seed menu
│  acme/app-testdata v2026.12.02-28e8e01
│  refreshed 2026-12-07 11:41 · stale no
│
│  ● s  Seed again                 Replace the data; current kept as @pre-seed
│  ○ f  Refresh                    Re-apply with demo.target_date=2026-12-08
│  ○ d  Refresh with other values  Change values, then refresh
│  ○ r  Reset to @seed             Back to the seeded state (2026-12-07 11:41)
│  ○ u  Undo last seed             no @pre-seed
│  ○ v  Verify                     Run the seed checks on the current data
│  ↑↓ Enter · letter · Esc back
└
```

After an action and its result the menu opens again; Esc goes back to where it was opened.

| Key | Action |
| --- | ------ |
| `s` | Resolve the seed version, then ask before replacing a non-empty database (`v1 → v2` when the source has a newer release). The current data is kept as `@pre-seed`; on a memory server the question says it is lost |
| `f` | Refresh now, no question |
| `d` | Refresh with other values: one question per refresh param. Each field starts empty with the current value shown; Enter alone keeps it, `-` sets the default, anything else is used exactly as typed or pasted (spaces and any Unicode kept; in a paste, a line break inside the text or a tab becomes a space, one at the end is dropped, and control characters are removed). Dates use `YYYY-MM-DD`. Yes/no params pick Keep, Yes, No or Default. Then all answers are checked together: an issue asks again only the params it names (an issue on all params asks them all), until the values are valid or Esc |
| `r` | Reset to `@seed` (asks first) |
| `u` | Undo the last seed: restore `@pre-seed` and drop the seed state (asks first) |
| `v` | Verify: `42 checks ok` or the failing checks |

Questions default to no; Esc cancels them. While an action runs, its progress appears on one line and the shortcuts (`q` included) are off until it ends; Ctrl+C still quits. Home is the live start screen: its status (uptime, connections; lock, capture, snapshots and a running seed operation as `seeding` when they apply) refreshes every second, and log lines appear in its log section. Log lines held during an action appear there afterwards; the result block counts the held warnings and errors. `d` toggles debug logging in place (status row `logging debug`). Esc at home prints a new start screen only when something else is below the live one. While a seed's `after` command runs, its block shows the executable and the time; its output lines only with debug logging. Errors print one line with the code and a hint, plus the last lines of the `after` command when it failed. A seed operation from another shell (`sidegres seed …`) logs `seed started (cli)` and its result line in the server terminal.

## Exit codes

Errors print a stable code, and the exit code depends on it:

| Exit | Codes |
| ---- | ----- |
| 0 | success, `UPGRADE_NOT_NEEDED` |
| 1 | `NOT_RUNNING`, `PGLITE_START_FAILED`, `PGLITE_EXITED` (the engine stopped and could not be reopened), `EXPORT_FAILED`, `DISK_FULL` (no space left on device; names the path when known, nothing is left behind, free space and retry), `PERMISSION_DENIED` (names the file or directory this user cannot read or write), `DATA_DIR_DAMAGED` (PGlite stopped while opening the data directory, e.g. a missing `pg_control` or WAL: move it aside, start again and restore a snapshot), `CONTROL_VERSION` (restart the running server with this version; the CLI and the server must be the same Sidegres version, and versions with seed support speak control protocol 3, which older ones refuse), `STARTUP_SETTING_FAILED` and `SESSION_RESTORE_FAILED` (server side only: the client gets them as a Postgres error) and other internal errors |
| 2 | `USAGE`, `CONFIG_INVALID`, `EXTENSION_UNKNOWN`, `NAME_INVALID`, `TARGET_MISMATCH`, `SEED_NOT_CONFIGURED`, `SEED_PARAM_INVALID`, `SEED_REQUIREMENT_MISSING`, `SEED_NO_REFRESH`, `SEED_NO_VERIFY`, `SEED_DATA_PRESENT` |
| 3 | `HOME_IN_USE` |
| 4 | `PG_MAJOR_MISMATCH` |
| 5 | `PORT_IN_USE` |
| 6 | `STOP_TIMEOUT`, `STOP_FAILED` |
| 7 | `FILE_EXISTS`, `SNAPSHOT_EXISTS` |
| 8 | `BASELINE_NOT_FOUND`, `SNAPSHOT_NOT_FOUND`, `SNAPSHOT_CHANGED`, `SEED_NOT_SEEDED` |
| 9 | `SCHEMA_MISMATCH` |
| 10 | `BUSY` |
| 11 | `FILE_NOT_FOUND` |
| 12 | `SCRIPT_UNSUPPORTED` |
| 13 | `IMPORT_FAILED` |
| 14 | `CAPTURE_ACTIVE` |
| 15 | `CAPTURE_NOT_ACTIVE` |
| 17 | `UPGRADE_UNSUPPORTED` |
| 18 | `UPGRADE_FAILED` |
| 19 | `SEED_SOURCE_UNAVAILABLE`, `SEED_MANIFEST_INVALID`, `SEED_CHECKSUM_MISMATCH`, `SEED_VERSION_MISMATCH` |
| 20 | `SEED_FAILED`, `SEED_VERIFY_FAILED`, `SEED_SCHEMA_CHANGED`, `SEED_HOOK_TIMEOUT` |

## Extensions

The contrib modules bundled with PGlite: `amcheck`, `auto_explain`, `bloom`, `btree_gin`, `btree_gist`, `citext`, `cube`, `dict_int`, `dict_xsyn`, `earthdistance`, `file_fdw`, `fuzzystrmatch`, `hstore`, `intarray`, `isn`, `lo`, `ltree`, `moddatetime`, `pageinspect`, `pg_buffercache`, `pg_freespacemap`, `pg_stat_statements`, `pg_surgery`, `pg_trgm`, `pg_visibility`, `pg_walinspect`, `pgcrypto`, `seg`, `tablefunc`, `tcn`, `tsm_system_rows`, `tsm_system_time`, `unaccent`, `uuid_ossp`.

Loading an extension makes it available for `CREATE EXTENSION`. With `-x pg_trgm --auto-create-extension`, Sidegres installs `pg_trgm` in `public` and restores it when that schema is recreated. See [automatic pg_trgm creation](./prisma.md#automatic-pg_trgm-creation) for Prisma migration compatibility.
