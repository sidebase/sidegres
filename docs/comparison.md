# Sidegres, PGlite Socket, Prisma Dev, and Docker Postgres

Sidegres and Docker Postgres completed all five rounds of the pooled Prisma and Nuxt workload. PGlite Socket and Prisma Dev both ran migrations on a fresh database, then hit a prepared statement collision when an app connection held the same statement name.

## Tested setup

| Tool | Tested build | Database and local workflow |
| --- | --- | --- |
| Sidegres | 0.1.0 candidate, PGlite 0.5.17, Postgres 18.7 | Disk or memory. A fresh shadow per connection on the same port. Terminal controls, snapshots, import, export, capture, and major-version upgrades. The test used `-x pg_trgm`. |
| PGlite Socket | 0.3.1, PGlite 0.6.1, Postgres 19.0 | Memory and one client by default. Supports disk, TCP, Unix sockets, extension loading, and starting an app with `DATABASE_URL`. The test used disk, 20 client slots, `--extensions=pg_trgm`, and a second server for shadow. |
| Prisma Dev | Prisma CLI 7.10.1, `@prisma/cli-dev` 0.16.28, `@prisma/dev` 0.25.2, PGlite 0.4.3, Postgres 17.5 | Named persistent instances, separate main and shadow TCP ports, ten client slots per endpoint, and a local HTTP endpoint. The test used direct TCP. |
| Docker Postgres | `postgres:18`, Postgres 18.6 | Persistent volume, independent sessions, and a separate shadow database created for the test. |

Prisma ORM 7 runs the standalone local database with `prisma dev`. Prisma ORM 8 uses that command to run a Composer app. [Prisma Local Postgres](https://www.prisma.io/docs/local-development/postgres) · [PGlite Socket CLI options](https://github.com/electric-sql/pglite/blob/main/packages/pglite-socket/src/scripts/server.ts#L78-L90) · [PGlite releases](https://github.com/electric-sql/pglite/blob/main/packages/pglite/CHANGELOG.md)

## Prisma and SQL behavior

The migration fixture used Prisma 7.9.1, five migrations, and a declared trigram GIN index. All four targets passed fresh `migrate deploy`, fresh `migrate dev`, and `migrate reset` with their extension and shadow setup in place.

| Probe | Sidegres | PGlite Socket | Prisma Dev | Docker Postgres |
| --- | --- | --- | --- | --- |
| `migrate dev` with an app holding prepared statement `s0` | Passed | `s0 already exists` | `s0 already exists` | Passed |
| Two clients with different unnamed statements | Both results correct | One client got the other's value | One client got the other's value | Both results correct |
| Read during another client's uncommitted write | Waited for the transaction | Waited for the transaction | Waited for the transaction | Read the committed state immediately |
| `SET` while two clients are connected | Shared setting | Shared setting | Shared setting | Session-local setting |
| Query after an ordinary SQL error | Recovered | Recovered | Recovered | Recovered |
| Bulk transfer | SQL import handles COPY data. Wire `COPY FROM STDIN` returns an unsupported error. | Wire COPY lost synchronization. A fresh connection timed out. | `pg_dump` produced data. The next query reset the connection and the server exited. | Native COPY passed |
| `db push --force-reset` with the trigram index | Passed with `--auto-create-extension`. Missing operator class with the default setup. | Missing operator class | Missing operator class | Missing operator class |

The embedded servers share one Postgres session per database. Sidegres gives each client its own wire-protocol statement names, while the engine still shares session settings. For automatic `pg_trgm` creation, extension migrations need `CREATE EXTENSION IF NOT EXISTS pg_trgm`. [Sidegres Prisma guide](prisma.md) · [Prisma's shared-session limits](https://www.prisma.io/docs/local-development/postgres#one-shared-session)

## Performance

Measured on November 29, 2026 on one shared Linux host with Node 26.13.1. All four targets used disk and reported `synchronous_commit=on`. Docker reported `fsync=on`. The embedded targets reported `fsync=off`. Prisma and Nuxt timings are p95 across five measured rounds after a warm-up. The insert case is the median of three hammer runs at pool 10 with a separate observer connection.

| Workload | Sidegres | PGlite Socket | Prisma Dev | Docker Postgres |
| --- | ---: | ---: | ---: | ---: |
| 1,000 inserts in one transaction | 223 ms | 278 ms | 3,396 ms | 194 ms |
| Prisma relation reads, pool 1 | 12.07 ms | 11.09 ms | 18.21 ms | 6.47 ms |
| Nuxt CRUD, pool 1 | 20.69 ms | 21.00 ms | 35.39 ms | 23.52 ms |
| Prisma relation reads, pool 10 | 37.19 ms | 32.60 ms | Connection closed in all rounds | 34.62 ms |
| Nuxt CRUD, pool 10 | 41.00 ms | Failed in all rounds | Blocked by the Prisma step | 46.39 ms |
| Full Prisma and Nuxt rounds passed | 5 / 5 | 0 / 5 | 0 / 5 | 5 / 5 |

Socket completed all three raw driver rounds at pool 10. The Nuxt test exposed unnamed statement, portal, and bind errors. [Benchmark commands](../.github/CONTRIBUTING.md#benchmarks)
