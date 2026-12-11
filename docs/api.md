# Programmatic API

`createServer` resolves once the server listens and throws `SidegresError` with the same `code` values as the CLI. It installs no signal handlers and never calls `process.exit`.

Start the Node process with `--stack-size=4000` (needs `ulimit -s` of at least 5 MB, the Linux and macOS default is 8 MB). With Node's default stack, deep recursion such as a recursive SQL function ends the PGlite engine instead of failing with `54001`. The CLI re-executes itself with this flag.

| Option | Default | Meaning |
| ------ | ------- | ------- |
| `port` | `5432` | `0` picks a free port; read it from `server.port` |
| `hosts` | `['127.0.0.1', '::1']` | Addresses to listen on |
| `mainDatabaseAliases` | `[]` | Exact names that also address the main `postgres` database |
| `dir` | `'./.sidegres'`; `<dataDir>.sidegres` if only `dataDir` is set; a temp directory in memory mode | Home directory |
| `dataDir` | `<dir>/data` | Data directory; `'memory://'` keeps it in memory |
| `extensions` | `[]` | Extension names, see [Extensions](./cli.md#extensions) |
| `autoCreateExtension` | `false` | Install `pg_trgm` in `public` on startup and when that schema is recreated. Requires `pg_trgm` in `extensions` |
| `syncCommit` | `true` on disk, `false` in memory | Write the WAL to the operating system before acknowledging each commit (no fsync) |
| `prisma.shadowDatabase` | `'prisma-shadow'` | Shadow database name, or `false` |
| `prisma.borrowAfterMs` | `0` (off) | Opt in to transaction borrowing after this many milliseconds |
| `lockTimeoutMs` | `0` (off) | Same as `--lock-timeout` |
| `maxConnections` | `100` | Same as `--max-connections` |
| `delta.excludeTables` | `[]` | Tables left out of capture and deltas |
| `healthFile` | none | Creates an empty file once listening. Startup reports `FILE_EXISTS` if the path is already in use |
| `onShutdownRequest` | `close()` | Called when `sidegres stop` asks this server to stop |
| `onFatal` | `close()` | Called after the PGlite engine exited unexpectedly and could not be reopened (in-memory database, failed reopen, more than 3 exits a minute or 5 in total, where an exit swallowed while answering a client's statement counts only toward the 5; already logged, error code `PGLITE_EXITED`); queries fail from then on |
| `logger` | silent | Any object with `debug`, `info`, `warn` and `error`, e.g. `console` |
| `seed` | none | Seed definition from `githubRelease`, `localDir` or `defineSeed`. `createServer` resolves after the automatic seed action. Not with `pglite` (`USAGE`) |
| `seedAuto` | `seed.auto` | Overrides the automatic action at start: `false`, `'if-empty'`, `'refresh'` |
| `seedConfirm` | refuse | `({ tableCount, rowCount, label, version, memory }, signal) => Promise<boolean>`, asked before a seed replaces existing data. `signal` aborts when the seed is cancelled or the server closes; the seed then fails with `ABORTED` without waiting for the answer |
| `onSeedProgress` | none | Progress of seed operations called without their own `onProgress` |
| `configDir` | `process.cwd()` | Base for relative `localDir` paths and the `after` working directory |
| `configFile` | none | The config file the seed came from; a later change makes seed calls and `seed.status()` warn |
| `signal` | none | Aborts the startup seed; `createServer` then rejects with `ABORTED` |
| `pglite` | | Advanced: a factory `(dataDir) => Promise<PGliteLike>` that opens the directory with another engine, such as an older PGlite. It skips the major check and the WAL flush; transfers are unavailable and `extensions` must be empty |

The server object has `port`, `hosts`, `url`, `shadowUrl` (`null` when off), `dataDir`, `homeDir`, `pgVersion`, `pgliteVersion`, `status()`, `close()` (safe to call twice) and `transfer`. `transfer` mirrors the commands: `export`, `import`, `snapshotSave`, `snapshotList`, `snapshotRestore`, `snapshotDelete`, `captureStart`, `captureStop`, `captureStatus` and `reset`. Each operation takes an optional `onProgress` callback.

## Seed

`server.seedStartup` holds the outcome of the automatic action at start (`null` without a seed): `{ action: 'none' | 'skipped-not-empty' | 'hint', message? }`, `{ action: 'seeded' | 'refreshed', result }` or `{ action: 'failed', during: 'check' | 'seed' | 'refresh', error: { code, message } }`. A seed failure at start never rejects `createServer`. `server.status()` gains a `seed` field (`null` without a seed).

`server.seed` mirrors `sidegres seed`. Each method takes an optional `onProgress` and `signal`:

| Method | Returns | Meaning |
| ------ | ------- | ------- |
| `run({ version?, params?, confirm?, verify? })` | `SeedResult` | Full seed. `version` is a release tag (`githubRelease` only). `params` are overrides like `--set` (`null` uses the manifest or schema default, ignoring the config value, until the config value for that key changes). `confirm: true` skips `seedConfirm`; without it a non-empty database asks `seedConfirm` and fails with `SEED_DATA_PRESENT` when refused. `verify: false` skips the checks |
| `refresh({ params? })` | `SeedResult` | Refresh step on the live database; only refresh params |
| `reset()` | `SeedResult` | Restore `@seed`, refresh if stale (memory servers seed again) |
| `undo()` | `SeedResult` | Restore `@pre-seed` and remove the seed state. The result has `version: ''` and empty `params`, since the restored data did not come from the seed |
| `verify()` | `{ total, failed }` | Run the checks read-only; `failed` lists `{ id, title, ok }` rows |
| `status()` | `SeedStatus` | State, staleness, params, newer release, disk use. No network |
| `prune({ all? })` | `{ removedBytes, removedEntries }` | Apply the cache limits, or empty the cache |

`SeedResult` has `operation`, `label`, `version`, `tableCount`, `rowCount`, `after` (the executable or `function`, never the arguments; `null` without one), `afterDurationMs`, `verify`, `params` (effective values, `null` = default), `seedSnapshot`, `preSeedSnapshot`, `fromCache` and `durationMs`.

### Definitions

- `githubRelease(repo, { version?, params?, auto?, after?, verifyOnSeed?, afterTimeoutMs?, hookTimeoutMs? })`: seed from GitHub release assets. `version` is `'latest'` (default) or a tag.
- `localDir(path, { params?, auto?, after?, verifyOnSeed?, afterTimeoutMs?, hookTimeoutMs? })`: seed from a folder with a `manifest.json`.
- `defineSeed({ label, id?, params?, paramValues?, refreshOn?, auto?, after?, verifyOnSeed?, afterTimeoutMs?, hookTimeoutMs?, resolve, apply, refresh?, isStale?, verify? })`: your own hooks. `params` is any Standard Schema object (for example a zod object).
- `isSeedDefinition(value)`: recognises a definition by its `kind` and `contract` fields, string `label` and `sourceId`, and its hooks as functions (`resolve`, `apply`, optional `refresh`, `isStale`, `verify`), also from another installed copy of the package.

Hooks get `{ dir, params, db, signal, progress, logger }`. `db` has:

| Method | Meaning |
| ------ | ------- |
| `import(file, { mode?, settings? })` | Run a SQL file in one transaction; the file's own `BEGIN`/`COMMIT` are dropped. `mode: 'replace'` only as the first call while staging |
| `exec(sql, { settings?, readOnly? })` | Run SQL text. With `settings`, it is wrapped in one transaction, so the SQL must not contain its own `BEGIN` or `COMMIT`. `readOnly` runs it inside `BEGIN READ ONLY … ROLLBACK` |
| `query(sql, params?, { settings?, readOnly? })` | Rows, with the same transaction rules as `exec` |
| `url` | The temporary server's URL while `after` runs, `null` otherwise (apply, verify, live database) |

`settings` are set with `set_config(name, value, true)` and end with the transaction. Calls run one at a time, also when started in parallel, and every call is followed by a session reset. In `refresh` all calls share one transaction: it commits when the hook returns and rolls back when it throws. A failed call there rolls back only its own work, so a hook can catch it and go on. In live `verify` the database is read-only: `import` fails with `USAGE` and `exec`/`query` always run read-only. [Seeding](./seed.md) covers the details and the manifest contract.
