+++
title = "Database indexing & PostgreSQL VACUUM: why Postgres ignores your index"
description = "Practical guide to database indexing and PostgreSQL VACUUM: reading EXPLAIN (ANALYZE, BUFFERS), composite column order, CONCURRENTLY, and stopping MVCC bloat."
date = 2026-12-05T11:10:00-05:00

[taxonomies]
tags = ["postgres", "databases", "reliability", "architecture"]

[extra]
noindex = true
kind = "guide"
seo_title = "Database Indexing & Postgres VACUUM: EXPLAIN ANALYZE Guide"
related = ["postgresql-sql-query-patterns-and-date-trunc-cheatsheet", "postgresql-vs-mysql-production-comparison", "pgbouncer-and-postgresql-connection-pooling-guide"]

[[extra.faqs]]
q = "Why does PostgreSQL ignore my index and run a Seq Scan instead?"
a = "PostgreSQL's planner skips an index when a sequential scan is genuinely cheaper (for example, on small tables or when the query returns more than ~10-20% of rows), when your WHERE clause wraps the indexed column in a function or type cast, when a composite index puts the wrong column first, or when table statistics are stale (run ANALYZE)."

[[extra.faqs]]
q = "What order should columns go in a composite B-tree index?"
a = "Put equality columns (=) first—starting with high-selectivity filters like tenant_id or status—and put range (<, >, BETWEEN) or ORDER BY columns last. For example, for WHERE tenant_id = $1 AND status = 'open' ORDER BY created_at DESC, index (tenant_id, status, created_at DESC)."

[[extra.faqs]]
q = "Why does CREATE INDEX lock writes in PostgreSQL, and how do I avoid it?"
a = "A plain CREATE INDEX takes a SHARE lock that blocks all INSERT, UPDATE, and DELETE statements until the index finishes building. On live tables, use CREATE INDEX CONCURRENTLY (outside a transaction block) so writes continue normally."

[[extra.faqs]]
q = "What does PostgreSQL VACUUM actually do?"
a = "Because PostgreSQL uses MVCC, UPDATE and DELETE leave dead row versions behind instead of erasing them immediately. Regular VACUUM (and autovacuum) marks that dead space reusable for future writes and prevents transaction-ID wraparound without locking the table. VACUUM FULL rewrites the entire table under an exclusive lock and should rarely be run on live production tables."
+++

Every backend engineer hits the same moment: a query takes 4 seconds in production, you add `CREATE INDEX` on the column in `WHERE`, you run the query again—and **`EXPLAIN ANALYZE` still says `Seq Scan`.**

Two months later, another table mysteriously grows from 2 GB to 18 GB even though row counts barely changed—because `UPDATE`-heavy traffic outran PostgreSQL's default `autovacuum` settings.

Database indexing and `VACUUM` are two halves of the same storage model in PostgreSQL. Here is how to read `EXPLAIN (ANALYZE, BUFFERS)` like an engineer, design indexes Postgres actually uses, create them without taking production down, and keep MVCC bloat under control.

## Step 1: Always run `EXPLAIN (ANALYZE, BUFFERS)`

Plain `EXPLAIN` only shows guesses. `EXPLAIN (ANALYZE, BUFFERS)` executes the query and shows **actual row counts, actual timing, and how many 8 KB pages Postgres read from memory vs. disk**:

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, title, created_at
FROM documents
WHERE tenant_id = '7f3c...'
  AND status = 'published'
ORDER BY created_at DESC
LIMIT 20;
```

Look at three numbers first:
1. **`actual rows` vs. `estimated rows`:** If the planner estimated `1` row and got `40,000`, statistics are stale (`ANALYZE documents;`) or columns are strongly correlated (`CREATE STATISTICS`).
2. **`Buffers: shared hit=... read=...`:** `hit` means already in RAM; `read` means disk I/O. A query doing `shared hit=250,000` is scanning 2 GB of pages even if it looks "fast" on a quiet laptop!
3. **`Rows Removed by Filter`:** High numbers mean Postgres pulled thousands of rows from the table or index only to throw them away afterward—your index does not match the query's filter or sort order.

## Five reasons PostgreSQL ignores your index

| Reason | Broken query / setup | Exact fix |
|---|---|---|
| **1. Wrapping the column in a function** | `WHERE date_trunc('day', created_at) = '2026-12-05'` or `WHERE lower(email) = $1` | Use a range (`created_at >= $1 AND created_at < $2`) or create an expression index: `CREATE INDEX ON users (lower(email))` |
| **2. Wrong composite column order** | Index on `(created_at, tenant_id)` for `WHERE tenant_id = $1 AND created_at > $2` | Put **equality columns first, range/sort columns last**: `(tenant_id, created_at DESC)` |
| **3. Implicit type mismatch** | Comparing a `TEXT` column to an integer, or `UUID` cast to `TEXT` | Match parameter types strictly to the column type |
| **4. Low selectivity / tiny table** | Query returns 40% of rows, or table has 100 rows | Postgres is right! A `Seq Scan` is genuinely faster than random index hops |
| **5. Leading wildcard `LIKE`** | `WHERE slug LIKE '%webhook%'` on a B-tree index | Use `pg_trgm` + a GIN trigram index (or `tsvector` full-text search) |

## Pick the right index type (and keep it tiny)

| Index type | Best for | Example |
|---|---|---|
| **B-tree** *(default)* | `=`, `<`, `>`, `BETWEEN`, `ORDER BY`, prefix `LIKE 'abc%'` | `(tenant_id, status, created_at DESC)` |
| **Partial B-tree** | Skewed tables where queries only care about a small active subset | `CREATE INDEX idx_jobs_pending ON jobs (run_at) WHERE status = 'pending'` |
| **Covering (`INCLUDE`)** | Index-only scans without touching the table heap | `CREATE INDEX idx_docs_list ON docs (tenant_id, created_at DESC) INCLUDE (title)` |
| **GIN** | `JSONB` containment (`@>`), arrays, full-text `tsvector`, `pg_trgm` | `CREATE INDEX idx_meta_gin ON docs USING GIN (metadata jsonb_path_ops)` |
| **BRIN** | Huge append-only time-series/log tables ordered physically by time | `CREATE INDEX idx_logs_ts ON logs USING BRIN (created_at)` |

Partial indexes are one of PostgreSQL's highest-leverage superpowers (and one reason we prefer Postgres in our [PostgreSQL vs MySQL comparison](@/posts/postgresql-vs-mysql-production-comparison.md)): if 99% of rows in a 10-million-row job table are `completed`, a partial index `WHERE status = 'pending'` stays a few kilobytes in RAM forever.

## Creating indexes in production without blocking writes

A standard `CREATE INDEX` locks out every `INSERT`, `UPDATE`, and `DELETE` on the table until the build finishes. On live production tables, always build concurrently:

```sql
CREATE INDEX CONCURRENTLY idx_orders_tenant_created
ON orders (tenant_id, created_at DESC);
```

Two operational gotchas to remember:
1. **`CONCURRENTLY` cannot run inside a transaction block (`BEGIN ... COMMIT`).** Most migration tools wrap each migration file in a transaction by default—configure your runner to disable transaction wrapping for that specific migration file (e.g. `-- no-transaction` in `sqlx`).
2. **If `CONCURRENTLY` fails midway** (for example, a unique index hits a duplicate row), Postgres leaves behind an **`INVALID`** index that still slows down writes while never being used for reads! Check `pg_index.indisvalid = false`, drop the invalid index, fix the data, and rebuild.

## PostgreSQL `VACUUM` in plain English (why bloat happens)

Because PostgreSQL implements MVCC using append-only row versions in the heap, running `UPDATE` or `DELETE` does **not** free disk space immediately—it marks the old tuple "dead" until no active transaction can see it.

**What `autovacuum` does automatically:**
- Reclaims dead tuple space inside table pages so new inserts/updates reuse it (avoiding unchecked file growth).
- Updates the **Visibility Map** (which enables fast Index-Only Scans!).
- Freezes old transaction IDs so the database never hits transaction-ID wraparound.

### Why `autovacuum` falls behind on busy tables

By default, PostgreSQL waits until **`20%` of a table (`autovacuum_vacuum_scale_factor = 0.2`)** turns into dead tuples before running `VACUUM`. On a 50-million-row table, that means **10 million dead rows** pile up before `autovacuum` even wakes up!

And there is a second killer: **a single forgotten `idle in transaction` session** (an app handler that opened `BEGIN`, hit an external timeout, and never ran `COMMIT`/`ROLLBACK`). As long as that old transaction stays open, `VACUUM` is legally forbidden from cleaning up *any* dead tuples created after it started.

### Two fixes that prevent 90% of bloat incidents

1. **Set a hard `idle_in_transaction_session_timeout`** (e.g., 30–60 seconds) on your application role so leaked transactions get killed automatically.
2. **Lower `autovacuum_vacuum_scale_factor` per high-churn table** (like outbox queues or session tables):

```sql
ALTER TABLE outbox_jobs SET (
    autovacuum_vacuum_scale_factor = 0.02,
    autovacuum_analyze_scale_factor = 0.01
);
```

And check dead tuple pressure anytime with one query:

```sql
SELECT
    relname,
    n_live_tup,
    n_dead_tup,
    last_autovacuum
FROM pg_stat_user_tables
ORDER BY n_dead_tup DESC
LIMIT 10;
```

**Never run `VACUUM FULL` casually on a live production table:** `VACUUM FULL` takes an `ACCESS EXCLUSIVE` lock (blocking all reads and writes) while rewriting the entire table. If you truly need to reclaim disk space online after a massive historical delete, use `pg_repack` instead.

## Frequently asked questions

**Why does PostgreSQL ignore my index and run a `Seq Scan` instead?**
PostgreSQL's planner skips an index when a sequential scan is genuinely cheaper (for example, on small tables or when the query returns more than ~10–20% of rows), when your `WHERE` clause wraps the indexed column in a function or type cast, when a composite index puts the wrong column first, or when table statistics are stale (run `ANALYZE`).

**What order should columns go in a composite B-tree index?**
Put equality columns (`=`) first—starting with high-selectivity filters like `tenant_id` or `status`—and put range (`<`, `>`, `BETWEEN`) or `ORDER BY` columns last. For example, for `WHERE tenant_id = $1 AND status = 'open' ORDER BY created_at DESC`, index `(tenant_id, status, created_at DESC)`.

**Why does `CREATE INDEX` lock writes in PostgreSQL, and how do I avoid it?**
A plain `CREATE INDEX` takes a `SHARE` lock that blocks all `INSERT`, `UPDATE`, and `DELETE` statements until the index finishes building. On live tables, use `CREATE INDEX CONCURRENTLY` (outside a transaction block) so writes continue normally.

**What does PostgreSQL `VACUUM` actually do?**
Because PostgreSQL uses MVCC, `UPDATE` and `DELETE` leave dead row versions behind instead of erasing them immediately. Regular `VACUUM` (and `autovacuum`) marks that dead space reusable for future writes and prevents transaction-ID wraparound without locking the table. `VACUUM FULL` rewrites the entire table under an exclusive lock and should rarely be run on live production tables.
