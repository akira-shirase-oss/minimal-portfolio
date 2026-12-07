+++
title = "Production SQL query patterns in PostgreSQL (DATE_TRUNC, CTEs, pagination, upserts)"
description = "Copy-pasteable PostgreSQL SQL query examples: DATE_TRUNC with time zones, CTEs, atomic upserts, keyset pagination, window functions, and SKIP LOCKED."
date = 2026-12-05T11:05:00-05:00

[taxonomies]
tags = ["postgres", "databases", "architecture", "reliability"]

[extra]
noindex = true
kind = "guide"
seo_title = "PostgreSQL SQL Query Patterns: DATE_TRUNC, CTEs & Upserts"
related = ["postgresql-indexing-explain-analyze-and-vacuum-guide", "postgresql-vs-mysql-production-comparison", "transactional-outbox-rust-postgresql"]

[[extra.faqs]]
q = "How does PostgreSQL DATE_TRUNC work with time zones?"
a = "DATE_TRUNC('day', created_at, 'America/New_York') (PostgreSQL 12+) truncates a TIMESTAMPTZ value to midnight in that specific time zone and returns a TIMESTAMPTZ. Calling DATE_TRUNC('day', created_at) without a time zone uses the database session's TimeZone setting (usually UTC), which can shift daily chart buckets unexpectedly."

[[extra.faqs]]
q = "Why is keyset pagination faster than OFFSET in PostgreSQL?"
a = "OFFSET 50000 forces PostgreSQL to scan and discard 50,000 rows before returning the next 20, making deep pages progressively slower. Keyset (cursor) pagination uses an indexed WHERE (created_at, id) < ($1, $2) predicate to jump straight to the next page in constant O(log N) time."

[[extra.faqs]]
q = "How do you safely claim background jobs in PostgreSQL without double processing?"
a = "Use SELECT ... FROM jobs WHERE status = 'pending' ORDER BY run_at LIMIT 10 FOR UPDATE SKIP LOCKED inside a transaction, paired with an UPDATE ... RETURNING. SKIP LOCKED lets multiple worker processes grab distinct rows concurrently without blocking each other."

[[extra.faqs]]
q = "Do CTEs (WITH queries) in PostgreSQL hurt query performance?"
a = "Since PostgreSQL 12, non-recursive CTEs referenced once are inlined by the query planner automatically (just like subqueries), so they no longer force an optimization fence. You can still write WITH name AS MATERIALIZED (...) when you deliberately want Postgres to compute a CTE once."
+++

Most SQL tutorials stop at `SELECT * FROM users WHERE active = true`. Real backend engineering lives in the next six queries: bucketing metrics by local day without shifting midnight, paginating a million rows without `OFFSET` melting your CPU, upserting atomically under retries, and claiming queued jobs safely across multiple workers.

Every query pattern below comes straight out of production PostgreSQL schemas we run across [Colophon CMS](@/colophon/_index.md), [Payment Sandbox](@/payment-sandbox/_index.md), and [AI Operations Layer](@/ai-operations-layer/_index.md). Bookmark this as a copy-paste reference.

## 1. Time-series bucketing with `DATE_TRUNC` (and the time zone trap)

Developers constantly reach for `DATE_TRUNC` to build daily revenue, request-count, or uptime charts. The classic mistake is forgetting which time zone midnight belongs to:

```sql
-- Truncate to calendar day in a specific IANA time zone (PostgreSQL 12+)
SELECT
    date_trunc('day', created_at, 'America/New_York') AS day_et,
    count(*)                                          AS total_orders,
    count(*) FILTER (WHERE status = 'failed')         AS failed_orders,
    coalesce(sum(amount_cents), 0)                    AS gross_cents
FROM orders
WHERE created_at >= now() - interval '30 days'
GROUP BY 1
ORDER BY 1 DESC;
```

Notice two clean PostgreSQL idioms here:
- **3-argument `date_trunc('day', timestamptz, 'America/New_York')`**: stays index-friendly on the `WHERE created_at >= ...` filter while bucketing cleanly into Eastern Time (including DST transitions!). Never put `date_trunc(...)` on the left side of a `WHERE` filter or Postgres will skip your B-tree index—see our [PostgreSQL indexing & EXPLAIN ANALYZE guide](@/posts/postgresql-indexing-explain-analyze-and-vacuum-guide.md).
- **`FILTER (WHERE ...)`**: far cleaner and easier to read than nested `SUM(CASE WHEN ... THEN 1 ELSE 0 END)`.

### Filling missing hours or days with `generate_series`

Charts break when a quiet hour has zero rows. Left-join `generate_series` so empty buckets return `0` instead of vanishing:

```sql
WITH buckets AS (
    SELECT generate_series(
        date_trunc('hour', now() - interval '23 hours'),
        date_trunc('hour', now()),
        interval '1 hour'
    ) AS hour_utc
)
SELECT
    b.hour_utc,
    count(e.id) AS events
FROM buckets b
LEFT JOIN events e
    ON e.created_at >= b.hour_utc
   AND e.created_at <  b.hour_utc + interval '1 hour'
GROUP BY b.hour_utc
ORDER BY b.hour_utc;
```

## 2. Atomic upsert + returning (`INSERT ... ON CONFLICT`)

Never run `SELECT` followed by `INSERT` or `UPDATE` in application code—two concurrent requests will race and hit unique constraint violations (`23505`). Let PostgreSQL handle the upsert atomically in one round-trip:

```sql
INSERT INTO api_quotas (tenant_id, period_start, request_count)
VALUES ($1, date_trunc('day', now(), 'UTC'), 1)
ON CONFLICT (tenant_id, period_start)
DO UPDATE SET
    request_count = api_quotas.request_count + 1,
    updated_at    = now()
RETURNING request_count;
```

And for idempotent writes where duplicates must be ignored cleanly (see [idempotency keys in PostgreSQL](@/posts/idempotency-keys-in-postgresql.md)):

```sql
INSERT INTO processed_webhook_events (provider, event_id)
VALUES ($1, $2)
ON CONFLICT (provider, event_id) DO NOTHING
RETURNING event_id;
```

## 3. Fast keyset (cursor) pagination instead of `OFFSET`

`OFFSET 100000 LIMIT 25` forces PostgreSQL to walk and throw away 100,000 rows on every request—and skips/duplicates rows whenever new items are inserted while the user scrolls.

Use a composite index on `(created_at DESC, id DESC)` and a tuple comparison cursor:

```sql
-- Supporting index
CREATE INDEX idx_posts_feed ON posts (created_at DESC, id DESC);

-- Page 1
SELECT id, title, created_at
FROM posts
ORDER BY created_at DESC, id DESC
LIMIT 25;

-- Next page (pass last row's created_at and id as $1 and $2)
SELECT id, title, created_at
FROM posts
WHERE (created_at, id) < ($1, $2)
ORDER BY created_at DESC, id DESC
LIMIT 25;
```

Row-value tuple comparisons `(created_at, id) < ($1, $2)` use the composite B-tree index directly and run in constant time whether you are on page 2 or page 20,000.

## 4. Latest row per group (`DISTINCT ON` vs. window functions)

To grab the single newest health check per monitor (a classic query in [Service Monitor](@/service-monitor/_index.md)):

```sql
-- PostgreSQL-specific DISTINCT ON (cleanest for top-1 per group)
SELECT DISTINCT ON (monitor_id)
    monitor_id,
    status_code,
    latency_ms,
    checked_at
FROM monitor_checks
ORDER BY monitor_id, checked_at DESC;
```

Need the **top 3** rows per group instead of just 1? Switch to `ROW_NUMBER()` inside a CTE:

```sql
WITH ranked AS (
    SELECT
        monitor_id,
        status_code,
        checked_at,
        row_number() OVER (
            PARTITION BY monitor_id
            ORDER BY checked_at DESC
        ) AS rn
    FROM monitor_checks
)
SELECT monitor_id, status_code, checked_at
FROM ranked
WHERE rn <= 3;
```

## 5. Concurrent job claiming (`FOR UPDATE SKIP LOCKED`)

This is the backbone of every PostgreSQL [transactional outbox](@/posts/transactional-outbox-rust-postgresql.md) and job queue (compare [PostgreSQL vs Redis for background job queues](@/posts/postgresql-vs-redis-for-background-job-queues.md)):

```sql
WITH next_jobs AS (
    SELECT id
    FROM outbox_jobs
    WHERE status = 'pending'
      AND run_at <= now()
    ORDER BY run_at ASC
    LIMIT 10
    FOR UPDATE SKIP LOCKED
)
UPDATE outbox_jobs j
SET status     = 'processing',
    attempts   = j.attempts + 1,
    locked_at  = now()
FROM next_jobs
WHERE j.id = next_jobs.id
RETURNING j.id, j.topic, j.payload;
```

Ten concurrent worker processes can run this exact query simultaneously; `SKIP LOCKED` ensures zero lock contention and zero duplicate claims.

## 6. Safe batch updates & deletes without long table locks

Never run `DELETE FROM audit_logs WHERE created_at < now() - interval '90 days'` on a 50-million-row table in one transaction—it holds locks, spikes WAL, and stalls autovacuum. Delete in bounded chunks inside a loop:

```sql
WITH batch AS (
    SELECT id
    FROM audit_logs
    WHERE created_at < now() - interval '90 days'
    ORDER BY id
    LIMIT 5000
)
DELETE FROM audit_logs a
USING batch b
WHERE a.id = b.id;
```

Repeat until `0` rows are affected, pausing briefly between batches so replication and autovacuum stay calm.

## Frequently asked questions

**How does PostgreSQL `DATE_TRUNC` work with time zones?**
`DATE_TRUNC('day', created_at, 'America/New_York')` (PostgreSQL 12+) truncates a `TIMESTAMPTZ` value to midnight in that specific time zone and returns a `TIMESTAMPTZ`. Calling `DATE_TRUNC('day', created_at)` without a time zone uses the database session's `TimeZone` setting (usually UTC), which can shift daily chart buckets unexpectedly.

**Why is keyset pagination faster than `OFFSET` in PostgreSQL?**
`OFFSET 50000` forces PostgreSQL to scan and discard 50,000 rows before returning the next 20, making deep pages progressively slower. Keyset (cursor) pagination uses an indexed `WHERE (created_at, id) < ($1, $2)` predicate to jump straight to the next page in constant `O(log N)` time.

**How do you safely claim background jobs in PostgreSQL without double processing?**
Use `SELECT ... FROM jobs WHERE status = 'pending' ORDER BY run_at LIMIT 10 FOR UPDATE SKIP LOCKED` inside a transaction, paired with an `UPDATE ... RETURNING`. `SKIP LOCKED` lets multiple worker processes grab distinct rows concurrently without blocking each other.

**Do CTEs (`WITH` queries) in PostgreSQL hurt query performance?**
Since PostgreSQL 12, non-recursive CTEs referenced once are inlined by the query planner automatically (just like subqueries), so they no longer force an optimization fence. You can still write `WITH name AS MATERIALIZED (...)` when you deliberately want Postgres to compute a CTE once.
