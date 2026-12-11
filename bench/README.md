# Benchmark

Two scripts that need no project schema and no Prisma. Both create their own tables.

## Load script

```sh
pnpm bench --url postgres://postgres@127.0.0.1:5432/postgres [--pool 10] [--label name] [--only a,b] [--soak 60]
```

- Talks to any Postgres through `pg`, so the same run works against sidegres and a Docker Postgres.
- `--pool` is the `pg.Pool` size (default 1, like Prisma's `connection_limit=1`).
- Creates and drops the table `bench_hammer`.
- Writes one JSON file per run to `bench/results/` (git-ignored) with the machine, the load average before and after,
  the server version, and per test: duration, ok/total, p50/p95 per operation and errors by SQLSTATE.
- Exit code 1 if the run could not start, a test recorded an error (an isolation leak counts) or a test timed out
  (180 s). A timeout stops the run, because its queries may still be running; the result file names it in `stoppedAfter`.

| Test | What it does |
| ---- | ------------ |
| `latency_select1` | 50 sequential `SELECT 1` |
| `latency_insert` | 50 sequential single-row inserts |
| `latency_read_page` | 30 sequential reads of 20 rows |
| `tx_1000_inserts` | one transaction with 1000 inserts |
| `parallel_10x_tx_100` | 10 transactions with 100 inserts each, in parallel |
| `parallel_mixed_10w` | 10 workers, 50 rounds of insert, update, read |
| `parallel_reads_20` | 20 workers, 10 reads of 50 rows each |
| `long_tx_blocks_others` | one transaction stays open 3 s; 20 reads start 100 ms later |
| `burst_50_reads` | 50 reads at once |
| `isolation_uncommitted_invisible` | a second connection must not see an uncommitted row; blocking until commit counts as correct |
| `soak` | only with `--soak <s>`: 8 workers, 4 reads per 20-insert transaction |

Borrowing: against sidegres, `long_tx_blocks_others` with `--pool` above 1 is expected to log one borrow (a statement
loan): it holds a transaction idle for 3 s while the reads wait on other connections, so they run inside it after
`borrowAfterMs`. Every other test must log 0 borrows; count the lines containing `ran inside the open transaction` in
the server output.

Start a server to measure, for example with a data directory on disk:

```sh
node src/cli/main.ts start --dir test/.tmp/bench/home --port 54431 --no-interactive
docker run -d --rm --name bench-pg -p 127.0.0.1:54432:5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17
```

## Crash loop

```sh
pnpm bench:crash   # env: CRASH_PORT (54420), CRASH_ROUNDS (10), CRASH_ARGS (extra start flags, e.g. --no-sync-commit)
```

Needs `psql` and `pg_isready`. Uses `test/.tmp/crash/`. Per round: four `psql` writers (single inserts and
200-row transactions that also update a seed table and increment a one-row counter), `kill -9` after 1 to 4 s,
restart, then checks: no transaction with fewer than 200 rows, counter equal to the number of 200-row batches (all
statements of a transaction survived or none did), seed table still 1000 rows, rows present. At the end `VACUUM` and
`REINDEX` of all tables.
Exit code 0 only if all rounds and the final check pass.

## Baseline (2026-11-28)

Machine: Linux 6.18, Intel Core i3-12100T (4 cores, 8 threads), 31 GB, Node 26.13.1, sidegres on PGlite 0.5.17
(Postgres 18.7) with a data directory on disk and the defaults at the time (`synchronous_commit` off with periodic flushes,
borrow after 1000 ms). Docker: `postgres:17` (17.11) with default settings.

**The machine was not idle.** Other sessions kept the 1-minute load average between 19.4 and 23.5 on 8 threads
during every run. Absolute numbers are therefore slower and noisier than on a quiet machine; single runs of the same
setup differ by up to 2x. Runs of different setups were interleaved so that all saw the same load.

Median of 3 runs (sidegres: 6), duration of the whole test, p50 per operation in parentheses:

| Test | sidegres pool 1 | sidegres pool 10 | Docker 17 pool 1 | Docker 17 pool 10 |
| ---- | --------------- | ---------------- | ---------------- | ----------------- |
| `latency_select1` | 34 ms (0.4) | 44 ms (0.6) | 46 ms (0.4) | 42 ms (0.4) |
| `latency_insert` | 76 ms (1.0) | 94 ms (1.1) | 131 ms (2.1) | 166 ms (2.9) |
| `latency_read_page` | 47 ms (1.4) | 52 ms (1.5) | 23 ms (0.6) | 35 ms (0.7) |
| `tx_1000_inserts` | 624 ms | 678 ms | 410 ms | 357 ms |
| `parallel_10x_tx_100` | 475 ms (269) | 596 ms (372) | 329 ms (197) | 205 ms (205) |
| `parallel_mixed_10w` | 1056 ms (20) | 1147 ms (21) | 2874 ms (50) | 900 ms (16) |
| `parallel_reads_20` | 299 ms (26) | 276 ms (25) | 81 ms (7) | 68 ms (5) |
| `long_tx_blocks_others` | 3033 ms (2922) | 3006 ms (1077) | 3018 ms (2913) | 3008 ms (9) |
| `burst_50_reads` | 72 ms (40) | 127 ms (68) | 28 ms (19) | 28 ms (17) |
| `isolation_uncommitted_invisible` | 507 ms | 507 ms | 6 ms | 8 ms |
| **total** | 6437 ms | 6655 ms | 6813 ms | 5032 ms |

All runs: 0 errors, `isolation_uncommitted_invisible` passed.

- Long transaction with pool 10: the other reads wait about 1.07 s, which matches the 1000 ms borrow threshold;
  with pool 1 they wait for the single pool connection (2.9 s).
- Isolation: sidegres blocks the second connection until the commit (500 ms in the test), Postgres answers at once.

Soak, 30 s, pool 10 (load 23.8 to 26.9): sidegres 10,506 operations, 0 errors, p50 18.1 ms, p95 55.9 ms;
Docker 17 16,396 operations, 0 errors, p50 2.9 ms, p95 73.4 ms.

Crash loop, 10 rounds (load 14 to 18, observed with `uptime` around the run; that run stored no load artifact, `crash.sh` now prints `uptime` at start and end): 0 partial transactions, counter matched the 200-row batches and seed table
intact in every round, `VACUUM` and `REINDEX` ok. Restart after `kill -9` (process start until `pg_isready`): 1.25 to
2.31 s, median 1.91 s. Log: `bench/results/crash.log` (git-ignored).

Open items:

- Rerun on a quiet machine to get absolute numbers.
- CLI startup (`--help` alone 1.2 to 1.4 s at load 40) adds to every start; check lazy loading of commands.

## Nuxt and Prisma release verification

Run from the repository root with Node 24 or newer, pnpm, and Docker. Install the fixture and build Sidegres first.

```sh
pnpm --dir test/prisma/nuxt install --frozen-lockfile
pnpm build
node bench/verify.ts smoke
node bench/verify.ts full --record-baseline
node bench/verify.ts full --baseline bench/results/<passing-full-run>/report.json
node bench/verify.ts soak
```

- `smoke` checks the pinned Prisma clients, Nuxt development and deployment, one load run per target, and one crash per managed target.
- `full` runs the same workflow, compares Sidegres with Docker PostgreSQL 18 in both commit modes and with PostgreSQL 17, and runs multiple recovery rounds. Each performance case gets one warm-up and five measured repetitions. Run on a quiet machine. Record the first baseline from a verified Sidegres revision, then compare on the same host with the same Node version and workload size. Use `--sidegres-bin` to test another built CLI.
- `soak` runs 30 minutes of mixed HTTP requests and 20 hard kills for each Sidegres commit mode. Docker gets a two-minute control and three kills. The ledger verifies acknowledged sync commits, checkpointed async commits, and transaction integrity. It reports any other async acknowledgements lost to process kills. The runner sets both commit modes explicitly.

For managed Sidegres runs of at least 30 minutes, `soakMemory` in the report compares the median Linux RSS during minutes 5 through 9 with the median of the final five samples. The soak fails if both growth thresholds are exceeded, 512 MiB and 50%. This is a budget for the fixture workload. Crash verification still runs when the memory budget is exceeded. The report retains the raw samples and records `null` when RSS measurements are unavailable.

The Nuxt fixture uses Sidegres with disk defaults for local development and deploys the same migrations to fresh and pre-seeded Docker databases. It checks the Studio page and exercises browse and edit through Studio's backend. The Prisma 6 and 7 fixtures test the default connection policy and opt-in borrowing. The runner fails if a required workload or repetition is missing. See the separate Prisma 8 RC log for experimental results.

`db push --force-reset` succeeds with the schema-only fixture. With the extension-backed index it drops `pg_trgm` and fails on `gin_trgm_ops` under standard behaviour. Sidegres with `--auto-create-extension` restores `pg_trgm` when Prisma recreates `public`. `migrate reset` works when the migration history installs the extension.

On NixOS, add `--prisma-docker`. The matrix uses Docker and the Nuxt fixture reuses its cached Prisma 7 schema engine. When running a single stage before the cache exists, run `node test/prisma/run.ts --docker --only v7` first. Set `PRISMA_SCHEMA_ENGINE_BINARY` to override the fixture's engine.

Pass `--stage performance` and repeat `--target` to narrow a comparison. External targets need permission to create their own temporary schema. The runner uses that schema for writes, drops it afterward, and leaves resets and crash tests to managed targets.

The `sidegres` benchmark target uses asynchronous commits. The `sidegres-sync` target uses the disk default. Keeping both target names allows comparisons with earlier benchmark reports.

```sh
node bench/verify.ts smoke --stage performance --target sidegres --target docker:18
node bench/verify.ts smoke --stage performance --target url:reference:BENCH_DATABASE_URL
node bench/verify.ts soak --soak-seconds 15 --crash-rounds 1
```

Find redacted logs, raw samples, crash ledgers and `comparison.md` under `bench/results/verify-*/`. The result includes the server and Docker image versions, machine load, memory samples, expected crash losses, and failures. The runner preserves the scratch fixture on failure. Shortened or filtered runs are diagnostic. Run both the complete `full` and `soak` profiles before release. Use the wire benchmark above on a disposable database to investigate a discrepancy below Prisma.

To qualify extension auto-create for release, repeat both profiles with the same packed CLI and add `--auto-create-extension`. The flag applies only to managed Sidegres targets. Docker stays the reference, and the runner still tests migration-owned extensions separately.
