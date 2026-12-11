# Contributing guide

Thank you to everyone who has contributed to this project by writing issues or opening pull requests. Your efforts help us improve and grow. We appreciate your support and look forward to your contributions!

Please see the GitHub [Code of Conduct](https://docs.github.com/en/site-policy/github-terms/github-community-guidelines) and follow any templates configured in GitHub when reporting bugs, requesting enhancements, or contributing code.

If you would like to report a security vulnerability, please DO NOT post an issue but instead follow our [Security reporting guide](./SECURITY.md).

## Bug reports

A bug is a reproducible issue caused by the package. Before opening a [new bug report](https://github.com/sidebase/sidegres/issues/new?labels=bug%2Cpending&template=bug-report.yaml), please:

- **Search for other issues relating to this bug** using the GitHub issue search
- **Check if the issue may have already been patched** in a newer version or inside the `main` branch
- **Isolate the issue** and include the exact commands, the output of `sidegres status`, your Node version, OS and, for Prisma issues, the Prisma version

## Feature requests

Use the [enhancement issue template](https://github.com/sidebase/sidegres/issues/new?labels=pending%2Cenhancement&template=enhancement.yml). Explain what problem it solves, how you would implement it, and whether it changes the CLI, the exit codes or the programmatic API.

> [!IMPORTANT]
> While we appreciate every request, we cannot accept them all. Please be understanding if we do not accept your request.

## Pull requests

Before opening a pull request, please open a corresponding issue outlining the bug or enhancement. Discuss larger changes in the issue first, so you do not spend time on a change we may disagree with.

1. [Fork](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/working-with-forks/fork-a-repo) the project and clone your fork
2. Enable the pinned pnpm with [Corepack](https://nodejs.org/api/corepack.html) and install: `corepack enable pnpm && pnpm install`
3. Create a branch from `main`: `git checkout -b <fix/enh/docs>/<issue_number>-<description>`
4. Make the change, add or update tests, and run `pnpm lint`, `pnpm typecheck` and `pnpm test`
5. [Open a pull request](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/proposing-changes-to-your-work-with-pull-requests/about-pull-requests) and fill out the template

> [!IMPORTANT]
> By submitting a pull request, you agree to license your work under the MIT license used by the project.

A member of the core team reviews every pull request, and CI runs lint, type checking, tests, a packaged smoke test on Windows and macOS, and package checks.

## Setup

Node 24 or newer and pnpm. Use `pnpm`, not `npm`.

```sh
pnpm install
pnpm dev start          # runs src/cli/main.ts directly, no build step
pnpm build              # tsdown into dist/
```

Before every commit: `pnpm lint`, `pnpm typecheck` and `pnpm test`.

Commits follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix(cli):`, `test:`, …).

## Code rules

- ESM, erasable TypeScript only: no enums, no parameter properties, no namespaces.
- No `any` and no `as Type` casts. Narrow, or parse with zod.
- No module-level mutable state. Options and the logger are passed in; only the CLI and config resolution read settings from `process.env`.
- Errors are `SidegresError` with a code listed in `docs/api.md`. New codes need an exit code in `src/cli/exitCodes.ts`.
- Tests never sleep for a fixed time. Wait for a condition; time-dependent logic takes an injected clock.
- Scratch files and temp directories go to `test/.tmp/` (git-ignored), never to the system temp directory.
- Comments only where the code cannot say it.

## Folders and dependency direction

| Folder | Responsibility | May import |
| ------ | -------------- | ---------- |
| `src/protocol/` | wire-protocol frames and messages | nothing |
| `src/config/` | settings schema, resolution, `defineConfig` | nothing |
| `src/home/` | home directory, `server.json`, snapshots on disk, recovery | nothing |
| `src/database/` | PGlite factory, `Database`, lock, extensions | `protocol` |
| `src/prisma/` | shadow database, transaction borrowing | `protocol`, `database` |
| `src/server/` | TCP server, client connections, statement namespaces | `protocol`, `database`, `prisma` |
| `src/transfer/` | export, import, snapshots, capture, deltas | `database`, `home`, `config` |
| `src/control/` | control socket protocol, server and client | `database`, `home`, `config` |
| `src/upgrade/` | cross-major upgrade, old PGlite in a child process | `transfer`, `home` |
| `src/cli/` | commands, runner, terminal UI | anything |

The app layer wires the folders together. `createServer.ts` and `offline.ts` share engine and lease management through `storage.ts`. The public API enters through `index.ts`. Root files such as `errors.ts`, `logger.ts` and `defaults.ts` are shared by all. `pnpm lint` enforces the table.

Child scripts for `upgrade` live in `src/upgrade/children/` as plain `.mjs`. The build copies the whole directory to `dist/upgrade/children/`. At run time they are copied next to the installed old PGlite, so their bare imports resolve there.

## Tests

```sh
pnpm test                                     # unit and integration projects
pnpm vitest run --project unit                # fast, no build
pnpm vitest run --project integration         # builds dist/ first (CLI process tests)
pnpm vitest run test/unit/upgrade             # one folder
pnpm test:network                             # tests that install packages from the npm registry
pnpm test:coverage                            # source branch and line coverage in coverage/source
pnpm test:coverage:cli                        # separate V8 records from built CLI processes in coverage/cli
```

Tests that time out on a loaded machine can be rerun with `--no-file-parallelism`.

Network tests carry the vitest tag `network` and are skipped unless the command line has `--tags-filter network` or `SIDEGRES_TEST_NETWORK=1` is set. The Postgres 16 upgrade test also needs `pg_dump` 16 or newer on the PATH and is skipped without it.

Set `SIDEGRES_TEST_CLI` to the absolute path of the installed tarball's `dist/cli/main.mjs` to run CLI subprocess tests and collect V8 records from that artifact. The source report includes untouched files in `src/`. The CLI report contains raw V8 records and lists the built modules those processes loaded. A hard-killed process cannot write its own coverage record.

### Coverage baseline

Source coverage from the 0.1.0 release checks on Linux. Network and native PostgreSQL tests ran separately.

| Source | Lines | Branches |
| --- | ---: | ---: |
| All source files | 88.38% | 79.40% |
| `home/dataLock.ts` | 90.00% | 81.25% |
| `home/serverInfo.ts` | 83.76% | 70.11% |
| `home/recovery.ts` | 89.06% | 74.35% |
| `database/Database.ts` | 96.05% | 94.59% |
| `upgrade/run.ts` | 96.42% | 87.67% |
| `transfer/archive/readArchiveMajor.ts` | 92.15% | 75.00% |
| `protocol/FrameReader.ts` | 100% | 100% |
| `protocol/messages.ts` | 100% | 97.56% |

### Fixtures

- `test/fixtures/sql/` and `test/fixtures/delta/`: scripts for the SQL reader and delta tests.
- `test/fixtures/upgrade/pg16.tgz` and `pg17.tgz`: tiny data directories made with PGlite 0.2.13 and 0.4.6. To rebuild one, install the old PGlite in an empty folder under `test/.tmp/`, copy `test/fixtures/upgrade/makeDataDir.mjs` into it, run `node makeDataDir.mjs ./data` there, then `tar -czf <major>.tgz -C data .`.

### Prisma fixtures

Real Prisma clients run one shared scenario against fresh servers (details in [`test/prisma/README.md`](../test/prisma/README.md)):

```sh
pnpm test:prisma                        # Prisma 6 (engine and adapter), 7, and the experimental 8
pnpm test:prisma --only v6-adapter,v7   # a subset
pnpm test:prisma --docker               # install and scenario inside node:24, e.g. on NixOS
```

They need network access and are not part of `pnpm test`.

## Benchmarks

For the Nuxt and Prisma release check, run the [repo-only verification runner](../bench/README.md#nuxt-and-prisma-release-verification).

Details in [`bench/README.md`](../bench/README.md).

```sh
pnpm bench --url postgres://postgres@127.0.0.1:5432/postgres [--pool 10]   # load script, any Postgres
pnpm bench:crash                                                          # kill -9 under write load, check integrity
```

Results go to `bench/results/` (git-ignored). Compare against the baseline in `bench/README.md` before a release.

## Release checks

CI (`.github/workflows/ci-pr.yml`) runs on every pull request and push to `main`. Every job finishes within 15 minutes. Slow checks are not part of CI; run them locally before a release:

```sh
pnpm test:network          # Postgres 16 and 17 upgrades (needs pg_dump 16+ on the PATH)
pnpm test:coverage         # compare with the coverage baseline above
pnpm test:prisma           # real Prisma clients
node bench/verify.ts smoke   # Nuxt and Prisma workflows, needs Docker (see bench/README.md)
```

Publishing is described in [`docs/release.md`](../docs/release.md).

## Release cycles

This package follows [Semantic Versioning 2.0.0](https://semver.org/). Before 1.0, minor versions may break.

Pre-releases are published with the `next` dist-tag and a suffix: `alpha` for early, untested builds and `rc` for release candidates.

## Additional questions

If you have any questions or would like to get in contact with us directly, feel free to [join our Discord server](https://discord.gg/NDDgQkcv3s)!
