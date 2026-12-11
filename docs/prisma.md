# What the server does for Prisma

- **Shadow database.** By default, a connection to `prisma-shadow` gets its own fresh in-memory instance with the same extensions. Sidegres closes it on disconnect. `prisma migrate dev` works while your app is connected. Each instance takes about 230 MB, so at most two exist at a time. A third shadow connection waits up to 30 s for one to close, then gets FATAL `53300` (`too many shadow databases in use`). One `prisma migrate dev` run uses one shadow connection; instances are never shared, because Prisma resets its shadow database at the start of each run.
- **Statement namespaces.** Prepared statement names are scoped per connection, so a pool, `migrate dev` and `psql` can run side by side. `DEALLOCATE ALL` closes only the sending connection's statements.
- **Session settings.** Active clients share one Postgres session. A session-level `SET` such as `SET search_path` affects other clients until the session is reset. Sidegres rolls back open work and resets settings when a client that used the database disconnects. Use `SET LOCAL` inside a transaction for settings that should apply only to that transaction.
- **Transactions.** Other connections wait behind an open transaction. Pass `tx` through helpers and extensions. `--borrow-ms 1000` is a compatibility option for apps that query through the global client inside a transaction. [Borrowing](./borrowing.md)

Copy `SHADOW_DATABASE_URL` from the startup banner after changing the shadow name. Sidegres rejects unknown database names with PostgreSQL error `3D000`. Use `/postgres` for the main database, or list a project's existing main database name in `mainDatabaseAliases` in `sidegres.config.ts`. Aliases match case exactly and must differ from `postgres`, `prisma-shadow`, and the configured shadow name.

## Tested versions

Release checks cover Prisma 6.19.3 with the query engine and `@prisma/adapter-pg`, and Prisma 7.9.1 with `@prisma/adapter-pg`. The Prisma 8.0.0-rc.36 fixture is experimental.

## Automatic pg_trgm creation

```sh
sidegres start -x pg_trgm --auto-create-extension
```

Sidegres installs `pg_trgm` in `public` and restores it when Prisma recreates that schema. A `gin_trgm_ops` index declared in `schema.prisma` can then be created during `prisma db push --force-reset`. Prisma's shadow database gets its extensions from migration SQL.

Use the bundled extension version in `public`. Migrations used with automatic creation need `CREATE EXTENSION IF NOT EXISTS pg_trgm`. If your migration history uses plain `CREATE EXTENSION pg_trgm`, keep the migration SQL and start with `-x pg_trgm` alone. This applies to fresh deploys and resets because both replay those migrations. Restarting with `--no-auto-create-extension` removes Sidegres's hook and keeps the installed extension and its indexes.

### Reset a project that owns its extension in migrations

Run `prisma migrate reset` on a disposable development or test database to replay its SQL, including indexes defined only in migration files. For a schema-only test reset that needs those objects, run `prisma db push --force-reset`, then apply test setup SQL that installs `pg_trgm` and creates those indexes. Return to migration-managed state with a fresh database or `migrate reset`.

```sh
pnpm exec prisma migrate reset
pnpm exec prisma migrate deploy
```

Use `sidegres export backup.sql` for portable SQL. This export includes the extension and application indexes. Physical backups also retain Sidegres's hook. The receiving Sidegres server applies its own setting on startup or restore.
