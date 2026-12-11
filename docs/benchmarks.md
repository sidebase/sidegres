# Benchmarks

From the baseline run on 2026-11-28, recorded in [`bench/README.md`](../bench/README.md): Linux, Intel Core i3-12100T (4 cores, 8 threads), Node 26.13.1, sidegres with a data directory on disk and default settings, against Docker `postgres:17` (17.11). **The machine was not idle**: other work kept the load average between 19.4 and 23.5 on 8 threads, so absolute numbers are slower and noisier than on a quiet machine. Median of 3 runs (sidegres: 6), p50 per operation in parentheses:

| Test | sidegres, pool 1 | Docker 17, pool 1 | Docker 17, pool 10 |
| ---- | ---------------- | ----------------- | ------------------ |
| 50 sequential `SELECT 1` | 34 ms (0.4 ms) | 46 ms (0.4 ms) | 42 ms (0.4 ms) |
| 50 sequential single-row inserts | 76 ms (1.0 ms) | 131 ms (2.1 ms) | 166 ms (2.9 ms) |
| 30 sequential reads of 20 rows | 47 ms (1.4 ms) | 23 ms (0.6 ms) | 35 ms (0.7 ms) |
| 1000 inserts in one transaction | 624 ms | 410 ms | 357 ms |
| 10 parallel transactions of 100 inserts | 475 ms | 329 ms | 205 ms |
| 10 workers, mixed insert, update, read | 1056 ms | 2874 ms | 900 ms |
| 20 parallel readers | 299 ms | 81 ms | 68 ms |

Sequential statements stay within about a millisecond of Docker Postgres. Work spread over many connections is slower, most of all parallel reads, because every statement waits for the lock.

In a crash loop of 10 rounds with `kill -9` under write load, no round lost part of a transaction, and `VACUUM` and `REINDEX` passed at the end. The restart after the kill took 1.25 to 2.31 s until `pg_isready`, median 1.91 s.
