# Borrowing

PGlite has one session, so one connection owns the database until its transaction ends. Use `tx` inside `prisma.$transaction`, including in helpers and extensions. A call through the global client uses a second connection and waits for the first transaction to finish.

Enable borrowing with `--borrow-ms 1000` to run an existing app that relies on those second connections. When the owner's transaction has been idle for that interval, a waiting connection can run inside it behind a `SAVEPOINT`.

- **Statement loan.** A waiting statement without its own transaction runs inside the open transaction until it finishes. If it fails, the server rolls back to the savepoint, so the owner's transaction survives.
- **Transaction loan.** A waiting plain `BEGIN`, sent as a simple query without options, gets a savepoint instead of a real transaction. Its `COMMIT` releases the savepoint and its `ROLLBACK` rolls back to it. The borrower sees transaction status `T` meanwhile. This covers clients that wrap every query in `BEGIN`, such as the Prisma 6 engine with `pgbouncer=true`.

Some things are never lent or borrowed:

- Transactions with their own settings (isolation level, read only, deferrable), cursors or `LOCK` are never lent.
- Connections whose `application_name` starts with `psql`, `pg_dump` or `pg_restore` never lend their transaction: a person or a dump holds it open on purpose.
- A `BEGIN` sent through the extended protocol (Parse and Bind), or with options such as `BEGIN ISOLATION LEVEL ...`, never borrows.
- Statements that would end or change the owner's transaction are never run as a borrower: `COMMIT`, `ROLLBACK`, `SAVEPOINT`, `PREPARE`, `COPY`, `LOCK`, `LISTEN`, `VACUUM`, `SET TRANSACTION` and similar. Such a statement inside a loan rolls back to the savepoint and disconnects the borrower.
- Only one loan is open at a time.
- A FunctionCall (`F`, sent by libpq's `lo_*` functions) during a loan rolls back to the savepoint and drops the borrower's socket.

Known gap: an extended-protocol `ROLLBACK` sent by a borrower whose borrowed transaction has failed fails with `42P03` (`cursor "u2_1" already exists`) instead of rolling back to the savepoint.

A borrowed statement runs with the owner's [session settings](./differences.md) (`search_path`, role, `TimeZone`, …), not its own, and a setting it changes stays with the owner. This holds for a borrowed Parse too: once `--borrow-ms` has passed, a Parse that could not get a metadata loan (below) runs as a statement loan under the owner's settings and sees the owner's uncommitted DDL; the warning below is logged. Temporary tables, SQL-level `PREPARE` names and `WITH HOLD` cursors are shared by all connections anyway.

A borrowed statement can see the owner's uncommitted rows. Its changes commit or roll back with the owner's transaction, even after the borrower receives a successful response. Sidegres logs the first occurrence of each pair of statements.

If the owner reaches `--lock-timeout` while other connections wait, Sidegres closes the owner and the active borrower. It rolls back the transaction before the next waiting connection can use the database.

```
06:26:56.470 warn  [#2] ran inside the open transaction of [#1], which seemed to wait for it. Real Postgres runs this on a second connection outside the transaction. The app likely queries through a second client inside a transaction (e.g. the global Prisma client instead of `tx`).
  statement: SELECT count(*)::int AS n FROM "user"
  transaction was at: INSERT INTO "user" (name) VALUES ('Ada')
```

When you see this warning, pass `tx` to the helper or extension doing the work. Remove the borrowing flag once all of those calls use `tx`.

## Metadata loans

Parse, Describe and Close of a statement, and Flush, do not wait for another connection's transaction while that connection sits idle in it, even with borrowing off. They run inside the open transaction under a savepoint that is always rolled back, and the later Sync is answered by the server. Bind and Execute still wait. Single-thread clients that prepare on one connection while another holds a transaction (`pgbench -M prepared -c 4 -j 1`) therefore do not deadlock.

Such a loan is granted only when the settings that change what a statement means are the same on both connections, and the transaction holds no relation lock stronger than DML takes and no lock on a type (`ALTER TYPE`, `ALTER DOMAIN`). Otherwise the message waits as before. A transaction that has not run a query yet (only `BEGIN`, `SET` and the like) lends only after it was idle for 200 ms: the loan takes the transaction's first snapshot, after which `SET TRANSACTION ISOLATION LEVEL` fails and a `REPEATABLE READ` snapshot is fixed. Known gaps:

- An uncommitted `CREATE FUNCTION` or `CREATE SCHEMA` takes no relation lock, so a Parse run this way sees it.
- `client_encoding` changed with `SET LOCAL` is not compared.
