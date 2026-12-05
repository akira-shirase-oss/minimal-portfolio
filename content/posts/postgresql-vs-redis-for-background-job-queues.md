+++
title = "PostgreSQL vs Redis for background job queues"
description = "PostgreSQL (FOR UPDATE SKIP LOCKED) vs Redis Streams/BullMQ for background jobs: dual-write safety, exact SQL & Redis code, bloat tuning, and when to switch."
date = 2026-11-23T12:30:00-05:00
updated = 2026-12-05

[taxonomies]
tags = ["postgres", "databases", "reliability", "architecture"]

[extra]
kind = "guide"
related = ["transactional-outbox-rust-postgresql", "postgresql-indexing-explain-analyze-and-vacuum-guide", "sqlx-pglistener-silently-drops-notifications"]

[[extra.faqs]]
q = "Can I use PostgreSQL as a background job queue in production?"
a = "Yes—for workloads under ~1,000 to 3,000 jobs per second, PostgreSQL with FOR UPDATE SKIP LOCKED, lease timestamps (locked_until), and a partial index on pending jobs is simpler, crash-durable, and avoids dual-write bugs between your database and Redis."

[[extra.faqs]]
q = "Can I use Postgres LISTEN/NOTIFY with a PostgreSQL job queue?"
a = "Yes—as a low-latency wake-up hint to avoid polling delay, never as the queue itself. Always keep a periodic poll fallback (e.g., 1-2s) and loop on sqlx::PgListener::try_recv() so a silent reconnect never stalls workers."

[[extra.faqs]]
q = "When does a Redis job queue (Streams, BullMQ, Sidekiq) beat PostgreSQL?"
a = "Redis beats PostgreSQL when you process tens of thousands of short-lived, high-churn jobs per second, need sub-millisecond dispatch latency, or want to keep heavy ephemeral queue churn completely off your primary OLTP database."

[[extra.faqs]]
q = "Why is pushing to Redis after a PostgreSQL commit dangerous?"
a = "It creates a dual-write race: if your server crashes or Redis blips between COMMIT and Redis XADD/LPUSH, the database state changed but the background job was lost forever. Reverse the order and a rolled-back DB transaction leaves a ghost job in Redis."
+++

**Start with PostgreSQL (`FOR UPDATE SKIP LOCKED`) for background job queues whenever you already run Postgres and process fewer than ~1,000–3,000 jobs per second.** You get transactional enqueueing (the job and your business state commit atomically), crash durability out of the box, SQL observability, and one fewer stateful daemon to secure and back up. **Choose Redis (Streams, BullMQ, or Sidekiq) when you dispatch tens of thousands of ephemeral jobs per second with sub-millisecond latency—or choose a dedicated append-only file journal (like [Durable Runner](@/durable-runner/_index.md)) when you want disk-fsynced job durability isolated from both your app database and RAM limits.**

Most teams spin up Redis on day one purely out of habit—and immediately introduce a dual-write bug between PostgreSQL and their job broker. Here is the failure-mode comparison, exact SQL vs. Redis Streams code, and how to keep a Postgres queue fast without autovacuum bloat.

## PostgreSQL vs. Redis job queues at a glance

| Dimension | PostgreSQL (`SKIP LOCKED`) | Redis (Lists / Streams / BullMQ) |
|---|---|---|
| **Atomic with business DB writes?** | **Yes** — same `BEGIN ... COMMIT` transaction | **No** — dual-write gap between Postgres `COMMIT` and Redis push |
| **Crash durability** | Full WAL durability (`fsync` on commit) | Depends on AOF: `appendfsync always` (slower) vs. `everysec` (up to 1 s loss) vs. none |
| **Throughput ceiling** | Hundreds to ~2,000–3,000 jobs/sec per primary | Tens to hundreds of thousands of jobs/sec |
| **Dead-letter inspection & reporting** | Native SQL (`JOIN` failed jobs with `tenants`, `orders`, `attempts`) | Custom dashboard / key scanning |
| **Memory footprint** | Disk-backed; only active partial index stays hot in RAM | **RAM-bound** — giant backlogs during outages can OOM Redis! |
| **Operational footprint** | Zero extra infrastructure if Postgres is already running | Second stateful server to secure, monitor, patch, and replicate |
| **Main scaling pain point** | MVCC dead tuples / `VACUUM` churn under extreme write rates | Persistence tuning, failover split-brain, and dual-write consistency |

## The failure mode that settles most debates: the dual-write gap

Suppose a customer pays for an order or an editor publishes a release in [Colophon CMS](@/colophon/_index.md), and your backend must fire a signed webhook and trigger a static site rebuild:

- **With Redis:** Your handler commits `UPDATE releases SET status = 'published'` in Postgres, then calls `XADD jobs * ...` on Redis. If the container OOMs, receives `SIGKILL`, or hits a network blip during those 2 milliseconds, Postgres says "published" while the rebuild job **never existed**. Reverse the order (push to Redis first, then commit Postgres) and a rolled-back DB transaction leaves a ghost rebuild job running on stale data!
- **With PostgreSQL:** You insert the domain write *and* the job row inside one transaction (the [transactional outbox pattern](@/posts/transactional-outbox-rust-postgresql.md)). Either both survive a crash, or neither does.

## Concrete implementation: PostgreSQL `SKIP LOCKED` vs. Redis Streams

### PostgreSQL queue (schema + atomic claim + dead-letter handling)

```sql
CREATE TABLE background_jobs (
    id            uuid        PRIMARY KEY,
    queue         text        NOT NULL DEFAULT 'default',
    payload       jsonb       NOT NULL,
    attempts      integer     NOT NULL DEFAULT 0,
    max_attempts  integer     NOT NULL DEFAULT 8,
    run_at        timestamptz NOT NULL DEFAULT now(),
    locked_until  timestamptz,
    completed_at  timestamptz,
    failed_at     timestamptz,
    last_error    text
);

-- Tiny partial index: only uncompleted, non-failed jobs stay in the hot index
CREATE INDEX idx_jobs_runnable
    ON background_jobs (queue, run_at, id)
    WHERE completed_at IS NULL AND failed_at IS NULL;

-- Aggressive autovacuum prevents bloat on high-churn queue tables
ALTER TABLE background_jobs SET (
    autovacuum_vacuum_scale_factor = 0.02,
    autovacuum_analyze_scale_factor = 0.01
);
```

Claim a batch safely across 10 concurrent worker instances with zero lock contention:

```sql
WITH next_jobs AS (
    SELECT id
      FROM background_jobs
     WHERE queue = $1
       AND completed_at IS NULL
       AND failed_at IS NULL
       AND run_at <= now()
       AND (locked_until IS NULL OR locked_until < now())
     ORDER BY run_at ASC, id ASC
     LIMIT 16
     FOR UPDATE SKIP LOCKED
)
UPDATE background_jobs j
   SET locked_until = now() + interval '60 seconds',
       attempts     = j.attempts + 1
  FROM next_jobs
 WHERE j.id = next_jobs.id
RETURNING j.id, j.payload, j.attempts, j.max_attempts;
```

### Redis Streams equivalent (`XADD` + `XREADGROUP` + `XAUTOCLAIM`)

With Redis, you must manage consumer groups, explicit `XACK`, and a separate `XAUTOCLAIM` sweeper to recover pending messages from crashed workers—*and* configure AOF persistence (`appendonly yes`) if losing queued work on reboot is unacceptable:

```bash
# Producer: append event to stream
redis-cli XADD jobs:webhooks '*' event_id evt_123 payload '{"order":42}'

# Worker: read up to 10 new messages inside consumer group "workers"
redis-cli XREADGROUP GROUP workers worker-1 COUNT 10 BLOCK 2000 STREAMS jobs:webhooks '>'

# Worker: acknowledge completion after webhook succeeds
redis-cli XACK jobs:webhooks workers 1733412000000-0

# Sweeper: reclaim stuck jobs idle > 60s from dead workers
redis-cli XAUTOCLAIM jobs:webhooks workers worker-2 60000 0-0 COUNT 10
```

## Four ways teams break PostgreSQL job queues (and how to prevent them)

1. **Letting completed rows sit unpruned forever:** Prune rows where `completed_at < now() - interval '7 days'` in bounded chunks of `LIMIT 1000` (or partition by day and `DROP TABLE` old partitions instantaneously).
2. **Using a boolean `running` column instead of `locked_until`:** A `kill -9`'d worker leaves `running = true` stuck forever. A timestamp lease recovers automatically once `locked_until < now()`.
3. **Holding a DB transaction open while executing the job:** Commit the claim query in 2 ms, execute the slow email/webhook HTTP call *outside* any transaction, and open a second 2 ms transaction to mark `completed_at = now()`.
4. **Relying solely on `LISTEN`/`NOTIFY` without a polling fallback:** `NOTIFY` is ephemeral; always keep a 1–2 s fallback poll and loop on [`sqlx::PgListener::try_recv()`](@/posts/sqlx-pglistener-silently-drops-notifications.md).

## When to move off your primary Postgres table

Watch `pg_stat_user_tables` (`n_dead_tup`) and disk write IOPS ([PostgreSQL indexing & `VACUUM` guide](@/posts/postgresql-indexing-explain-analyze-and-vacuum-guide.md)). Move queues off your primary app database when:
- Queue updates exceed **~2,000–3,000 transitions/sec** and compete with user-facing OLTP reads/writes for WAL bandwidth.
- Jobs are purely ephemeral, sub-millisecond fire-and-forget tasks (use **Redis Streams**).
- You want dedicated, crash-tested at-least-once job execution with strict capacity backpressure (`503 at_capacity`) and zero Redis RAM limits (the exact gap we built [Durable Runner](@/durable-runner/_index.md) to fill, verified at 1,000,000/1,000,000 sustained submits).

## Frequently asked questions

**Can I use PostgreSQL as a background job queue in production?**
Yes—for workloads under ~1,000 to 3,000 jobs per second, PostgreSQL with `FOR UPDATE SKIP LOCKED`, lease timestamps (`locked_until`), and a partial index on pending jobs is simpler, crash-durable, and avoids dual-write bugs between your database and Redis.

**Can I use Postgres `LISTEN`/`NOTIFY` with a PostgreSQL job queue?**
Yes—as a low-latency wake-up hint to avoid polling delay, never as the queue itself. Always keep a periodic poll fallback (e.g., 1–2 s) and loop on `sqlx::PgListener::try_recv()` so a silent reconnect never stalls workers.

**When does a Redis job queue (Streams, BullMQ, Sidekiq) beat PostgreSQL?**
Redis beats PostgreSQL when you process tens of thousands of short-lived, high-churn jobs per second, need sub-millisecond dispatch latency, or want to keep heavy ephemeral queue churn completely off your primary OLTP database.

**Why is pushing to Redis after a PostgreSQL commit dangerous?**
It creates a dual-write race: if your server crashes or Redis blips between `COMMIT` and Redis `XADD`/`LPUSH`, the database state changed but the background job was lost forever. Reverse the order and a rolled-back DB transaction leaves a ghost job in Redis.
