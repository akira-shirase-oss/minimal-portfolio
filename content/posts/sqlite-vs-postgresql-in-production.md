+++
title = "SQLite vs PostgreSQL in production: when single-node WAL beats a remote DB"
description = "SQLite WAL mode vs PostgreSQL in production: real latency & concurrency math, Rust/SQLite pragma setup, safe online backups, and when to migrate."
date = 2026-11-22T09:10:00-05:00
updated = 2026-12-05

[taxonomies]
tags = ["postgres", "databases", "reliability", "architecture"]

[extra]
seo_title = "SQLite vs PostgreSQL in Production: WAL vs Remote DB"
kind = "guide"
related = ["python-sqlite-wal-mode-concurrency-production-guide", "postgresql-row-level-security-multi-tenant-saas", "postgresql-vs-mysql-production-comparison"]

[[extra.faqs]]
q = "Can SQLite handle 100,000+ requests per day in production?"
a = "Yes, easily—if most of those requests are reads and writes are kept short in WAL mode. On a modest NVMe VPS, SQLite routinely serves tens of thousands of reads per second because there is zero TCP round-trip or serialization overhead."

[[extra.faqs]]
q = "When should you move from SQLite to PostgreSQL?"
a = "Move to PostgreSQL when you need multiple horizontally scaled app servers writing concurrently, heavy parallel write throughput, database-enforced Row-Level Security (RLS) across tenants, LISTEN/NOTIFY, or managed point-in-time recovery decoupled from one VPS disk."

[[extra.faqs]]
q = "How do you prevent SQLITE_BUSY errors in production SQLite?"
a = "Enable PRAGMA journal_mode = WAL, set PRAGMA busy_timeout = 5000, separate a single bounded writer pool (max_connections = 1) from a multi-connection reader pool, and start write transactions with BEGIN IMMEDIATE so deferred read-to-write upgrades never fail immediately."

[[extra.faqs]]
q = "Is it hard to migrate from SQLite to PostgreSQL later?"
a = "Not if you keep your SQL standard from day one: use STRICT tables, PRAGMA foreign_keys = ON, explicit ISO-8601 UTC timestamps or integer epochs, and avoid SQLite-only type affinity shortcuts."
+++

**Use SQLite (in WAL mode) in production when your service runs on a single server, reads vastly outnumber writes, and you want sub-millisecond local queries with zero network hops. Use PostgreSQL when you need multiple app servers writing concurrently, Row-Level Security, heavy parallel write throughput, or managed remote hosting decoupled from your VPS disk.**

We run **both** across our own Rust services—not out of ideology, but because each matches the failure domain of the product:
- [Service Monitor](@/service-monitor/_index.md) uses **SQLite** on its own droplet so it keeps observing outages even if external managed database networks wobble (and passes a 1,000,000-read load gate cleanly).
- [Colophon CMS](@/colophon/_index.md) and [Payment Sandbox](@/payment-sandbox/_index.md) use **PostgreSQL** (Neon in production) for strict multi-tenant [Row-Level Security](@/posts/postgresql-row-level-security-multi-tenant-saas.md), immutable double-entry triggers, and concurrent writers.

Here is the real production breakdown of **SQLite WAL vs. PostgreSQL**—including the exact Rust/SQLite pragma setup, how to separate reader and writer pools, safe online backup commands, and the exact moment SQLite hits a hard wall.

## SQLite (WAL) vs. PostgreSQL at a glance

| Dimension | SQLite (WAL mode) | PostgreSQL |
|---|---|---|
| **Architecture** | Embedded file in the same OS process | Client-server process (local or managed remote) |
| **Per-query network latency** | **0 ms** (in-process page cache / NVMe read) | 0.2 ms (local Unix socket) to 5–30 ms (remote cloud DB) |
| **Read concurrency** | Excellent — many concurrent readers never block a writer | Excellent — MVCC + [PgBouncer](@/posts/pgbouncer-and-postgresql-connection-pooling-guide.md) |
| **Write concurrency** | **Strictly one writer at a time** per `.db` file | Many concurrent row-level writers across tables |
| **Horizontal app scaling** | Single-node only (without replication/distributed forks) | Multiple stateless app servers & rolling deploys out of the box |
| **Multi-tenant security** | OS file permissions; app enforces tenant scoping | Engine-level roles, `GRANT`, and Row-Level Security (`FORCE RLS`) |
| **Schema & types** | Loose type affinity unless `STRICT` tables are declared | Strict types (`uuid`, `timestamptz`, `jsonb`, `ENUM`, `EXCLUDE`) |
| **Backups & PITR** | `VACUUM INTO` / online backup API / Litestream WAL streaming | `pg_dump`, continuous WAL archiving / PITR, managed snapshots |

## Why SQLite in WAL mode is dramatically faster than its reputation

Out of the box, SQLite uses legacy rollback journaling (`DELETE` mode), which blocks readers during writes and disables foreign keys—earning SQLite an unfair reputation for locking up under web traffic.

Turning on **Write-Ahead Logging (WAL)** plus five explicit pragmas transforms it into a remarkably calm single-node production store:

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -64000; -- ~64 MiB page cache per connection
```

### The production Rust (`sqlx`) pattern: separate reader & writer pools

The single best way to eliminate `SQLITE_BUSY` errors in a concurrent Rust Axum service is to create **two `SqlitePool`s pointing at the same WAL file**:
- **`writer_pool` (`max_connections(1)`):** serializes all write transactions cleanly in-process via Tokio's async queue instead of fighting over SQLite's file lock!
- **`reader_pool` (`max_connections(8)` with `.read_only(true)`):** serves concurrent `SELECT` queries at full NVMe/RAM speed without ever waiting behind writers.

```rust
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};
use std::{str::FromStr, time::Duration};

pub async fn open_sqlite_pools(db_url: &str) -> Result<(sqlx::SqlitePool, sqlx::SqlitePool), sqlx::Error> {
    let base = SqliteConnectOptions::from_str(db_url)?
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
        .busy_timeout(Duration::from_secs(5))
        .foreign_keys(true);

    // 1. Single serialized writer connection (zero SQLITE_BUSY write collisions!)
    let writer = SqlitePoolOptions::new()
        .max_connections(1)
        .acquire_timeout(Duration::from_secs(5))
        .connect_with(base.clone())
        .await?;

    // 2. Concurrent read-only pool (never blocks on writes in WAL mode)
    let reader = SqlitePoolOptions::new()
        .max_connections(8)
        .acquire_timeout(Duration::from_secs(3))
        .connect_with(base.read_only(true))
        .await?;

    Ok((writer, reader))
}
```

*(Using Python instead of Rust? See our dedicated [Python + SQLite WAL mode & `BEGIN IMMEDIATE` guide](@/posts/python-sqlite-wal-mode-concurrency-production-guide.md).)*

Why the **0 ms network hop** matters in practice: a dashboard page that runs 12 small SQL queries against a remote cloud Postgres 15 ms away pays `12 × 15 ms = 180 ms` in network round-trips before rendering a byte. On local SQLite WAL, those same 12 queries often finish in **under 1 millisecond total**.

## Four places where SQLite hits a real wall (and PostgreSQL wins)

1. **Multi-node writes & blue/green hosts:** The moment you run two app servers behind a load balancer, a local SQLite file cannot be shared safely across NFS/EFS (POSIX file locking over network filesystems corrupts SQLite!). PostgreSQL supports multiple stateless app nodes natively.
2. **Sustained parallel write bursts:** Even with WAL and batched transactions, one physical file accepts one committing writer at a time. When multiple background workers, webhook ingesters, and user checkouts hammer different tables concurrently, PostgreSQL's row-level MVCC locking scales cleanly.
3. **Database-enforced security & constraints:** PostgreSQL gives you native `FORCE ROW LEVEL SECURITY`, `EXCLUDE` constraints, `JSONB` GIN indexes, `FOR UPDATE SKIP LOCKED` job queues, and transactional `pg_advisory_xact_lock`.
4. **WAL checkpoint starvation:** In SQLite WAL mode, a single long-running read query prevents WAL checkpointing, allowing the `-wal` file to grow unboundedly until reads slow down. Keep read transactions short and monitor `-wal` size!

## Safe online backups & restore verification (never use `cp`!)

Copying a live WAL-mode `.db` file with `cp` while writes are active can capture a torn, corrupt database missing committed frames from `-wal`. Always snapshot atomically with `VACUUM INTO` (or Litestream) and test restoring the snapshot on a fresh file:

```bash
# 1. Create a consistent, compacted online snapshot without blocking readers
sqlite3 /var/lib/monitor/app.db "VACUUM INTO '/var/backups/monitor/app-$(date -u +%Y%m%dT%H%M%SZ).db';"

# 2. Prove the backup is structurally intact (must print "ok")
sqlite3 /var/backups/monitor/app-*.db "PRAGMA integrity_check;"
```

## Decision checklist

- **Choose SQLite WAL** if one VPS handles your traffic comfortably, reads dominate writes (> 90%), you want the smallest failure domain (no external DB outage takes you down), and you run regular `VACUUM INTO` / Litestream backups with restore drills.
- **Choose PostgreSQL** if you need multi-server deploys, concurrent write-heavy pipelines, multi-tenant RLS, rich `JSONB`/full-text/`pgvector` indexing, or managed point-in-time recovery (also compare [PostgreSQL vs MySQL](@/posts/postgresql-vs-mysql-production-comparison.md) and [PostgreSQL vs MongoDB](@/posts/postgresql-vs-mongodb.md)).
- **Running both in one product family is totally valid:** use SQLite WAL for self-contained edge/monitoring nodes that must keep recording during external network outages, and PostgreSQL for multi-tenant SaaS backends where strict roles, RLS, and horizontal scaling matter.

## Frequently asked questions

**Can SQLite handle 100,000+ requests per day in production?**
Yes, easily—if most of those requests are reads and writes are kept short in WAL mode. On a modest NVMe VPS, SQLite routinely serves tens of thousands of reads per second because there is zero TCP round-trip or serialization overhead.

**When should you move from SQLite to PostgreSQL?**
Move to PostgreSQL when you need multiple horizontally scaled app servers writing concurrently, heavy parallel write throughput, database-enforced Row-Level Security (RLS) across tenants, `LISTEN`/`NOTIFY`, or managed point-in-time recovery decoupled from one VPS disk.

**How do you prevent `SQLITE_BUSY` errors in production SQLite?**
Enable `PRAGMA journal_mode = WAL`, set `PRAGMA busy_timeout = 5000`, separate a single bounded writer pool (`max_connections = 1`) from a multi-connection reader pool, and start write transactions with `BEGIN IMMEDIATE` so deferred read-to-write upgrades never fail immediately.

**Is it hard to migrate from SQLite to PostgreSQL later?**
Not if you keep your SQL standard from day one: use `STRICT` tables, `PRAGMA foreign_keys = ON`, explicit ISO-8601 UTC timestamps or integer epochs, and avoid SQLite-only type affinity shortcuts.
