# Deltas

A delta is plain SQL in one transaction:

```sql
-- sidegres delta v1
-- baseline: @capture 2026-11-28T05:26:15.703Z
-- schema: sha256:81186428336156903f20903468dcbd73840fe94f79c4a3beb3ce9a9aaf4f2ed8
-- created: 2026-11-28T05:26:18.303Z by sidegres 0.1.0 (Postgres 18)
BEGIN;
SET LOCAL datestyle = 'ISO, YMD';
SET LOCAL intervalstyle = 'postgres';
SET LOCAL extra_float_digits = 1;
INSERT INTO "public"."author" ("email", "id", "name") VALUES (NULL, '3', 'Linus');
UPDATE ONLY "public"."author" SET "email" = 'grace@example.org' WHERE "id" = '2';
SET CONSTRAINTS ALL IMMEDIATE;
SELECT pg_catalog.setval('"public"."author_id_seq"', 3, true);
COMMIT;
```

The schema fingerprint in the header is compared with the target. A mismatch is a warning, or an error with `--strict`.

Sidegres validates deferred constraints before applying the generated sequence updates, including in older v1 files. New files also do this when run directly with `psql`. PostgreSQL treats sequence operations such as `setval` and `nextval` separately from row rollback. If execution fails or the process stops after a sequence operation takes effect, that sequence may remain advanced. [PostgreSQL sequence behavior](https://www.postgresql.org/docs/18/functions-sequence.html)

## Conflicts

When a delta meets data that differs from its baseline, `--on-conflict` decides what happens:

- `error` (default) rolls back row changes on a duplicate key or an `UPDATE` or `DELETE` that matches no row. The error names the table and key.
- `update`: inserts become upserts on the primary key; statements that match no row are counted and skipped.
- `skip`: inserts that conflict and statements that match no row are counted and skipped.

## Limits

- **Data only.** A delta carries no `CREATE` or `ALTER`; structure travels through your migrations. Both sides need the same schema.
- **Unique values that move between rows.** If one row gives up a unique value that another row takes in the same delta (row 1 changes its email from x to y while a new row 2 gets x, or two rows swap values), the statement order can violate the unique constraint. The import then fails with `IMPORT_FAILED` and names the statement; sidegres does not reorder statements.
- **User triggers do not fire.** The rows that triggers wrote (audit rows, counters) are in the delta already, and firing the triggers again would duplicate them. `sidegres import` disables enabled user triggers with `ALTER TABLE … DISABLE TRIGGER` inside the apply transaction and enables them again before the commit; a failed apply rolls that back too. Foreign keys are still checked. Triggers set to `ENABLE ALWAYS` or `ENABLE REPLICA` are left alone. A delta run with `psql` fires triggers.
- **Foreign-key cycles.** Tables that reference each other in a cycle are written inside `SET LOCAL session_replication_role = replica`, which skips the foreign-key triggers. PGlite allows that. On a real Postgres it needs a superuser, and the delta file says so in a comment.
- Tables listed in `delta.excludeTables` are left out on both sides.
