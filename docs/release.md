# Release runbook (`@sidebase/sidegres`)

ESM-only, published public under the `@sidebase` scope; the tarball ships `dist/`, `LICENSE`, `README.md` and `package.json`. Same release flow as `sidebase/streamctl`, `sidebase/ssm-secrets` and `sidebase/nuxt-auth`.

## One-time setup: register the trusted publisher

There is no publish secret. `.github/workflows/release.yml` authenticates with the OIDC token from `id-token: write`. npm still has to know which workflow may publish:

On npmjs.com, package settings for `@sidebase/sidegres`, add a trusted publisher for repository `sidebase/sidegres`, workflow `release.yml`. Until then a run fails at publish on auth, having changed nothing. A new trusted publisher must publish within 2 days or it expires. If npmjs.com does not offer the setting before the package exists, publish `0.1.0` once by hand from a clean checkout of the tag (`npm publish --access public`), then register the publisher.

## Cutting a release

From `main`, up to date, with the [local release checks](../.github/CONTRIBUTING.md#release-checks) passing. `npm version` bumps `package.json`, commits it with the bare version as the subject, and tags that commit, so the bump and the tag cannot drift apart.

```sh
npm version minor          # or patch / major / prerelease --preid rc
git push --follow-tags
gh release create vX.Y.Z --title vX.Y.Z --generate-notes
```

Then **publish** the release. A draft triggers nothing.

Publishing runs the workflow: checks out the tag, refuses if the tag and `package.json` version disagree, runs `lint` / `typecheck` plus `publint` and `attw`, then `npm publish --provenance`. It does not run the test suite (about 35 minutes), so tag only a commit whose PR CI is green. A `vX.Y.Z-rc.1` tag goes to the `next` dist-tag instead of `latest`.

A failed run leaves the tag and release intact, so re-running the workflow retries. Afterwards, check the tarball on npm and that provenance is attached.

There is no `CHANGELOG.md`: the GitHub release notes are the changelog. `--generate-notes` only lists commit subjects, so add user-facing notes by hand (below).

## Notes for the next release (0.1.0)

First release. Paste into the release body.

### Added

- `sidegres` CLI: `start` (default), `status`, `stop`, `export`, `import`, `snapshot`, `capture`, `reset`, `upgrade`.
- Interactive key shortcuts while the server runs in a terminal: export, snapshot, restore, capture, seed menu, debug logging, URLs, recent log (`g`), `psql`, help, quit. Home is one live start screen: the status (uptime, connections, lock, capture, snapshots) refreshes every second and log lines show in a log section below it; a new one follows every action, resize and Ctrl+Z. `d` toggles debug logging in place.
- Debug logging shows a line per connection (`connected · <application_name> · main`) and per query, with its duration and the SQL.
- Home directory (`./.sidegres` by default) with `server.json`. A second CLI call to that home talks to the running server through a control socket. One process owns a disk data directory at a time, even across different homes or symlink paths.
- Settings from flags, environment variables and `sidegres.config.{ts,mjs,js}` (`defineConfig`), with one precedence order: flag, environment, config file, default.
- Export and import as plain SQL (WASM `pg_dump`, streaming script reader) or as a data-directory archive (`.tgz`). Replace imports build a new directory and swap it in, with rollback and crash recovery.
- Named snapshots with metadata and a schema fingerprint; `reset` to an empty database or to a snapshot.
- Capture: record only the rows changed between two points in time as a small SQL delta, plus `export --since <baseline>` and delta import with `--on-conflict error|update|skip`.
- `sidegres upgrade` for data directories of an older Postgres major: Postgres 17 (PGlite 0.3.x and 0.4.x) without local tools, Postgres 16 (PGlite 0.2.x) with the machine's `pg_dump`. The original directory is kept as a backup.
- Programmatic API: `createServer`, `defineConfig`, `SidegresError` and the types behind them.
- Prisma fixtures for Prisma 6 and 7 (Prisma 8 release candidate as experimental), a load script and a crash test.
- Animated boot splash for `start` in a terminal; off with `--no-splash` or `SIDEGRES_NO_SPLASH=1`.
- Seeding with test data ([docs/seed.md](https://github.com/sidebase/sidegres/blob/main/docs/seed.md)): a `seed` in the config (`githubRelease`, `localDir` or `defineSeed`) seeds an empty database at start and refreshes stale data (`seed.auto`, `--seed`/`--no-seed`, `SIDEGRES_SEED_AUTO`). `sidegres seed run|refresh|reset|undo|verify|status|prune` with repeatable `--set key=value`, `--tag` and `--no-verify`; the seed menu on key `t`. Releases download once into a per-user cache with size and age limits (`SIDEGRES_SEED_CACHE_DIR`, `SIDEGRES_SEED_CACHE_MAX`, `SIDEGRES_SEED_CACHE_MAX_AGE_DAYS`), private repositories through `gh`, the newest cached release when offline, and a daily check for newer releases (`SIDEGRES_SEED_UPDATE_CHECK=0` turns it off). Each seed saves `@seed` and keeps the replaced data as `@pre-seed`. Seed order: apply, verify, then `after`. Verify is written for the release schema and runs before `after` (e.g. `prisma migrate deploy`), so checkouts with newer migrations seed fine. Custom `defineSeed` verify hooks see the schema before `after`. A refresh that fails on migrated live data offers seeding again in the seed menu. When `after` changed the user tables or columns, the seed result says so, and a refresh or verify that then fails on a missing table or column fails with `SEED_SCHEMA_CHANGED` and points to a newer release instead. API: `createServer({ seed, seedAuto, seedConfirm })`, `server.seed`, `server.seedStartup`, and `status().seed`.
- Snapshot metadata: `origin` can now be `seed` (for `@seed` and `@pre-seed`). Tools that read `snapshots/*.json` should accept the new value; older Sidegres builds treat such records as invalid and leave them out of `snapshot list`.
- Exit codes 19 (seed source, manifest, checksum, version) and 20 (seed failed, verify failed, schema changed by `after`).

### Known limits

See [Differences from a real Postgres](https://github.com/sidebase/sidegres/blob/main/docs/differences.md) for details.

- A running statement cannot be cancelled or timed out (`lock_timeout` and `statement_timeout` only end the wait for the database), and while it runs the server accepts no connections and does not answer `status`, `stop` or SIGTERM.
- One shared session and one statement at a time. Session settings are per connection, but changes are found in the SQL text: one made only inside a trigger is not saved, and a custom setting once used exists (empty) for every connection.
- Temporary tables, SQL-level `PREPARE` names and `WITH HOLD` cursors are shared while their connection is open; ones created through the extended protocol or inside a function stay until the server stops. No `LISTEN`/`NOTIFY` between connections.
- Advisory calls inside larger SQL share PGlite's locks across connections (a warning is logged once per connection), and `pg_locks` does not show the server's locks.
- With Node's default stack (`createServer` in a process without `--stack-size=4000`, Windows, `ulimit -s` below 5 MB), a recursive SQL-language function or `jsonb` nested tens of thousands deep can still end the engine; a disk database is reopened.
- No `COPY … FROM STDIN` over the wire, no authentication, no TLS.
- Encoding conversions other than LATIN1 to UTF8 fail. The statement guards are static: SQL built at run time (split strings, an `EXECUTE` of a variable, SQL passed to `query_to_xml`) gets past them, and the conversions turned off in the catalog stop most of it with `42883` instead. A deliberate run-time rewrite of `pg_conversion` through a split-string `EXECUTE` can still end the engine: a disk database is reopened and the catalog repaired, a memory server exits. The `pg_conversion` guard also refuses `EXPLAIN`, `SELECT … FOR UPDATE` and `COPY (SELECT …)` over it.
- Disk commits survive a process kill, not an operating system crash or power loss: there is no fsync.
- The 5 engine exits allowed per process never reset: a long-running disk server shuts down on the 6th, even days apart.
- Idle timeouts can be set only with a `SET` sent as a simple query of its own; `lock_timeout` and `statement_timeout` must be set before the wait starts and do not cover advisory lock waits.
- `RESET` returns to the startup values only when sent as a statement of its own.
- `LISTEN` and `UNLISTEN` do not follow `ROLLBACK TO SAVEPOINT`. A channel listened to inside a function or `DO` block gets the notifications its connection sends and is not unlistened when that connection closes.
- A FunctionCall during a loan drops the borrower's socket, and a borrower's extended-protocol `ROLLBACK` in a failed transaction fails with `42P03`.
- The startup user name is not applied (every connection is `postgres`), login event triggers never fire, and internal statement names such as `c6_s1` show in errors and `pg_prepared_statements`.
- Defaults differ from a typical production server: `C` collation, `default_text_search_config = simple`, almost no ICU locales, `fsync=off`, `allow_system_table_mods=on`, no lz4, no JIT, no pgvector or PostGIS. One CPU core, and the WebAssembly heap never shrinks.
- One answer holds at most 2 GiB; no parallel `pg_dump -j`.
