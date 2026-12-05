+++
title = "Zero-downtime PostgreSQL migrations: NOT NULL, lock_timeout, and CONCURRENTLY"
description = "How to run safe zero-downtime PostgreSQL migrations: lock_timeout, NOT VALID check constraints, adding NOT NULL columns safely, and CONCURRENTLY indexes."
date = 2026-12-05T12:00:00-05:00

[taxonomies]
tags = ["postgres", "databases", "reliability", "architecture"]

[extra]
kind = "guide"
seo_title = "Zero-Downtime PostgreSQL Migrations: Locks & NOT NULL"
related = ["postgresql-indexing-explain-analyze-and-vacuum-guide", "neon-postgres-migrations-without-superuser", "postgresql-upgrade-guide-eol-pg-upgrade-and-zero-downtime"]

[[extra.faqs]]
q = "Why does a fast ALTER TABLE in PostgreSQL still take down production?"
a = "ALTER TABLE acquires an ACCESS EXCLUSIVE lock. Even if the change itself takes 2 milliseconds, waiting behind one 30-second reporting query puts every new SELECT, INSERT, and UPDATE behind the ALTER TABLE in the lock queue—freezing the entire app until the queue clears. Always set a short lock_timeout (e.g. 2s) and retry."

[[extra.faqs]]
q = "How do you add a NOT NULL constraint to an existing PostgreSQL table without locking writes?"
a = "Do not run ALTER TABLE ... ALTER COLUMN ... SET NOT NULL directly on a large live table. First add a CHECK (col IS NOT NULL) NOT VALID constraint (instant metadata lock), run ALTER TABLE ... VALIDATE CONSTRAINT (scans rows without blocking reads or writes), and on PostgreSQL 12+ SET NOT NULL can then skip the full table scan automatically."

[[extra.faqs]]
q = "Does ADD COLUMN ... DEFAULT lock and rewrite the table in PostgreSQL?"
a = "Since PostgreSQL 11, adding a column with a non-volatile constant default (like DEFAULT false or DEFAULT 0) is a fast metadata-only operation that does not rewrite existing rows. Volatile defaults (like DEFAULT random() or a function call) still rewrite the table."

[[extra.faqs]]
q = "Why does CREATE INDEX CONCURRENTLY fail inside migration tools?"
a = "Most migration runners (sqlx, Flyway, Prisma, Knex) wrap each SQL migration file inside BEGIN ... COMMIT automatically, and PostgreSQL forbids CREATE INDEX CONCURRENTLY inside a transaction block. Disable transaction wrapping for that specific migration file (for example, -- no-transaction in sqlx)."
+++

You run a two-line migration on a busy afternoon: `ALTER TABLE orders ADD COLUMN archived boolean DEFAULT false;`. Locally it takes 1 millisecond. In production, the entire API freezes for 45 seconds and requests time out across every endpoint.

Nothing was wrong with the table rewrite (PostgreSQL 11+ makes constant `DEFAULT` additions metadata-only). What killed your API was the **lock queue**: a slow analytics query held a read lock on `orders`, your `ALTER TABLE` queued behind it asking for an `ACCESS EXCLUSIVE` lock, and **every single normal `SELECT` and `INSERT` that arrived afterward lined up behind `ALTER TABLE` and stalled.**

Here is the exact zero-downtime PostgreSQL migration playbook—including `lock_timeout`, safe `NOT NULL` enforcement via `NOT VALID`, `CREATE INDEX CONCURRENTLY`, and why you must never edit an already-applied migration.

## Safe vs. dangerous PostgreSQL DDL operations

| Migration change | Naive command (danger!) | Safe zero-downtime pattern |
|---|---|---|
| **Add nullable column or constant default** | `ALTER TABLE t ADD COLUMN c bool DEFAULT false;` *(no `lock_timeout`)* | Wrap with **`SET lock_timeout = '2s';`** and retry if busy |
| **Add `NOT NULL` to existing column** | `ALTER TABLE t ALTER COLUMN c SET NOT NULL;` *(scans table under `ACCESS EXCLUSIVE`)* | Add `CHECK (c IS NOT NULL) NOT VALID` → `VALIDATE CONSTRAINT` → `SET NOT NULL` (PG 12+) |
| **Add foreign key** | `ALTER TABLE child ADD FOREIGN KEY ...` *(scans child + locks both tables)* | Add `FOREIGN KEY ... NOT VALID` → `VALIDATE CONSTRAINT` |
| **Add index** | `CREATE INDEX ...` *(blocks all writes via `SHARE` lock)* | `CREATE INDEX CONCURRENTLY ...` (outside a transaction block) |
| **Rename or drop a column** | `ALTER TABLE t RENAME COLUMN a TO b;` *(breaks running app instances instantly)* | Expand-and-contract across 2 deploys: add new column → backfill → switch reads/writes → drop old |

## Rule 1: Never run DDL without `lock_timeout`

Setting `lock_timeout` guarantees your migration fails fast and retries instead of piling up 500 blocked web requests behind a long-running query:

```sql
SET lock_timeout = '2s';
SET statement_timeout = '10s';

ALTER TABLE documents
    ADD COLUMN archived boolean NOT NULL DEFAULT false;
```

If a reporting query is holding `documents`, the migration aborts cleanly in 2 seconds with `ERROR: canceling statement due to lock timeout`, normal web traffic stays completely unaffected, and your deploy script retries 5 seconds later.

## Rule 2: Adding `NOT NULL` (or a Foreign Key) without blocking traffic

On a 20-million-row table, `ALTER TABLE events ALTER COLUMN tenant_id SET NOT NULL;` holds an `ACCESS EXCLUSIVE` lock for the entire duration of the sequential scan.

Split it into three lock-safe steps instead:

```sql
-- Step 1: Instant metadata lock (checks future writes only, skips existing rows)
SET lock_timeout = '2s';
ALTER TABLE events
    ADD CONSTRAINT events_tenant_id_not_null
    CHECK (tenant_id IS NOT NULL) NOT VALID;

-- Step 2: Scans existing rows under SHARE UPDATE EXCLUSIVE (reads & writes continue!)
SET lock_timeout = '0';
ALTER TABLE events
    VALIDATE CONSTRAINT events_tenant_id_not_null;

-- Step 3 (PostgreSQL 12+): Postgres sees the valid CHECK constraint and sets NOT NULL
-- instantly without rescanning the table, then drop the redundant CHECK.
SET lock_timeout = '2s';
ALTER TABLE events
    ALTER COLUMN tenant_id SET NOT NULL,
    DROP CONSTRAINT events_tenant_id_not_null;
```

The exact same `NOT VALID` + `VALIDATE CONSTRAINT` pattern works for adding `FOREIGN KEY` constraints without stalling writes on either the parent or child table.

## Rule 3: `CREATE INDEX CONCURRENTLY` outside transactions

In `sqlx` (the migrator we use across [Colophon CMS](@/colophon/_index.md) and [Payment Sandbox](@/payment-sandbox/_index.md)), add `-- no-transaction` as the first line of the migration file so the runner executes outside `BEGIN ... COMMIT`:

```sql
-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_tenant_created
    ON events (tenant_id, created_at DESC);
```

And remember to check `pg_index.indisvalid` if a concurrent build ever fails—an aborted `CONCURRENTLY` leaves an `INVALID` index behind until dropped (see our [PostgreSQL indexing & VACUUM guide](@/posts/postgresql-indexing-explain-analyze-and-vacuum-guide.md)).

## Rule 4: Expand-and-contract for breaking schema changes

During a zero-downtime deploy (rolling containers or graceful `systemd` reload), **old code and new code run against the same database at the same time.**

Never rename or drop a column in a single release:
1. **Release 1 (Expand):** Add the new column (`display_name`), dual-write both old and new columns in the app, and backfill existing rows in bounded chunks of 5,000 rows (never one giant `UPDATE`!).
2. **Release 2 (Switch):** Read exclusively from the new column; stop reading/writing the old column.
3. **Release 3 (Contract):** Drop the old column once no running binary references it.

## Rule 5: Never edit an already-applied migration (enforce checksums in CI)

Once a migration file has merged or touched *any* staging or production database, treat it as immutable. Editing `0018_add_tokens.sql` in place makes `sqlx migrate run` refuse to boot every existing environment due to a checksum mismatch! Always write a forward `0019_...` migration, commit a migration checksum manifest verified in CI, and test migrations against a real non-superuser role before deploy day (see [Neon Postgres migrations without superuser](@/posts/neon-postgres-migrations-without-superuser.md)).

## Frequently asked questions

**Why does a fast `ALTER TABLE` in PostgreSQL still take down production?**
`ALTER TABLE` acquires an `ACCESS EXCLUSIVE` lock. Even if the change itself takes 2 milliseconds, waiting behind one 30-second reporting query puts every new `SELECT`, `INSERT`, and `UPDATE` behind the `ALTER TABLE` in the lock queue—freezing the entire app until the queue clears. Always set a short `lock_timeout` (e.g. `2s`) and retry.

**How do you add a `NOT NULL` constraint to an existing PostgreSQL table without locking writes?**
Do not run `ALTER TABLE ... ALTER COLUMN ... SET NOT NULL` directly on a large live table. First add a `CHECK (col IS NOT NULL) NOT VALID` constraint (instant metadata lock), run `ALTER TABLE ... VALIDATE CONSTRAINT` (scans rows without blocking reads or writes), and on PostgreSQL 12+ `SET NOT NULL` can then skip the full table scan automatically.

**Does `ADD COLUMN ... DEFAULT` lock and rewrite the table in PostgreSQL?**
Since PostgreSQL 11, adding a column with a non-volatile constant default (like `DEFAULT false` or `DEFAULT 0`) is a fast metadata-only operation that does not rewrite existing rows. Volatile defaults (like `DEFAULT random()` or a function call) still rewrite the table.

**Why does `CREATE INDEX CONCURRENTLY` fail inside migration tools?**
Most migration runners (`sqlx`, Flyway, Prisma, Knex) wrap each SQL migration file inside `BEGIN ... COMMIT` automatically, and PostgreSQL forbids `CREATE INDEX CONCURRENTLY` inside a transaction block. Disable transaction wrapping for that specific migration file (for example, `-- no-transaction` in `sqlx`).
