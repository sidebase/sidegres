# Prisma fixtures

Standalone packages that run one shared scenario (`scenario.ts`) with real Prisma clients against a sidegres server.

| Fixture | Versions | Runs |
|---|---|---|
| `v6` | `prisma`, `@prisma/client`, `@prisma/adapter-pg` 6.19.3 | `scenario:engine` (built-in engine, `pgbouncer=true`), `scenario:adapter` |
| `v7` | `prisma`, `@prisma/client`, `@prisma/adapter-pg` 7.9.1 | `scenario` (driver adapter) |
| `v8` | `prisma` 8.0.0-rc.36, `@prisma/orm-postgres` 8.0.0-rc.25 | `scenario`, experimental, own scenario (see `v8/README.md`) |

`v7` is pinned to 7.9.1, not the newest 7.x: under `trustPolicy: no-downgrade`, pnpm refuses 7.10.0 and 7.10.1 with `ERR_PNPM_TRUST_DOWNGRADE` (no trusted-publisher evidence). 7.9.1 is the newest release that passes. Do not loosen the trust policy to move it up.

`v6/pnpm-workspace.yaml` overrides `chokidar` to 4.0.1: every Prisma 6.16 to 6.19 release pulls `chokidar@4.0.3` through `@prisma/config` and `c12@3.1.0`, and 4.0.3 has no provenance while 4.0.1 has, so the trust policy rejects it. chokidar is only used for c12's watch mode, which the Prisma CLI does not use.

## Layout

- `schema/models.prisma` and `schema/migrations/`: shared models and migrations, no generator or datasource.
- `<fixture>/header.prisma`: generator and datasource. `prepare.ts` writes `<fixture>/prisma/schema.prisma` (header + models) and a fresh copy of the migrations. Every scenario script runs it first, because the scenario adds a migration and a model.
- `<fixture>/pnpm-workspace.yaml` makes each fixture its own pnpm root: it allows the Prisma build scripts and keeps the repository's trust policy. Install with a plain `pnpm install` inside the fixture; `--ignore-workspace` would skip this file and the Prisma build scripts.

## Runner

```sh
pnpm test:prisma                      # v6-engine, v6-adapter, v7, v8
pnpm test:prisma --only v6-adapter,v7  # comma list
pnpm test:prisma --docker             # install and scenario inside node:24
```

The runner starts two servers per fixture. The main server uses default transaction isolation. The second enables
borrowing with a 1,000 ms threshold. Both make `pg_trgm` available. Source runs use memory, and `--sidegres-bin`
uses the installed CLI with disk defaults. All URLs get `connect_timeout=30`: under load a shadow instance
boots slower than the Prisma 6 engine's default 5 s and the engine reports `P1001`. After the scenario, the runner
runs two client tool steps on the host against the main server: `psql` (counts the public tables) and
`pg_dump --inserts --no-owner --no-privileges` (must contain `INSERT INTO`). Each is `skip` with a note when the
binary is missing or its major version is older than the server's. It installs a fixture with `pnpm install --frozen-lockfile` when
`node_modules/.modules.yaml` is missing (also repairs an interrupted install). A fixture that runs longer than 15
minutes is killed with its whole process group. Ctrl-C (SIGINT) or SIGTERM kills the running fixture's process group and removes
its container before the runner exits. Logs go to `test/.tmp/prisma-run/logs/` (fixture output, opt-in server log for the borrow
count). The exit code is non-zero if a fixture other than the experimental `v8` fails; a `v8` failure is reported
and can be left out with `--only`. Needs network (package and engine downloads), so it is not part of `pnpm test`.

`--docker` runs install and scenario in a `node:24` container (`--network host`, named
`sidegres-prisma-<fixture>-<pid>`). `test/prisma` is mounted read-only and copied without `node_modules` to
`/tmp/work/test/prisma` in the container; the servers still run on the host. `test/.tmp/prisma-run/docker-home` is
mounted as the container's `HOME` (`/cache`) and caches the pnpm store and Prisma engines between runs. With a rootful
daemon the container runs as the host user (`--user uid:gid`), so no root-owned files appear; with rootless Docker
container root already is the host user and `--user` is left out. Use it on NixOS, where Prisma cannot
download its engines (404 for `linux-nixos`).

## Running by hand

Start two in-memory servers, the second with borrowing enabled:

```sh
pnpm dev start --memory --port 54401 -x pg_trgm --no-interactive &
pnpm dev start --memory --port 54402 --borrow-ms 1000 --no-interactive > test/.tmp/borrow.log 2>&1 &
```

Then, in a fixture directory:

```sh
export DATABASE_URL=postgres://postgres@localhost:54401/postgres
export SHADOW_DATABASE_URL=postgres://postgres@localhost:54401/prisma-shadow
export BORROW_DATABASE_URL=postgres://postgres@127.0.0.1:54402/postgres
export SIDEGRES_BORROW_LOG=$PWD/../../.tmp/borrow.log
pnpm install
pnpm run scenario:adapter   # v6; or scenario:engine, or scenario in v7
```

Each run needs fresh servers: the first step is `migrate deploy` on an empty database. Each step prints `name ok|fail ms`, and the process exits non-zero on an unexpected result. On NixOS, Prisma cannot download its engines; run the fixture inside `node:24` with `--network host`.
