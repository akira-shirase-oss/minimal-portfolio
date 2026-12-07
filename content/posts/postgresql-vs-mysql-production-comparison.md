+++
title = "PostgreSQL vs MySQL in production: decided by failure modes"
description = "PostgreSQL vs MySQL compared by real production trade-offs: transactional DDL, MVCC vs InnoDB clustered indexes, JSONB, RLS, and when MySQL still wins."
date = 2026-12-05T10:40:00-05:00

[taxonomies]
tags = ["postgres", "databases", "architecture", "reliability"]

[extra]
noindex = true
kind = "guide"
seo_title = "PostgreSQL vs MySQL (2026): Real Production Trade-Offs"
related = ["sqlite-vs-postgresql-in-production", "postgresql-vs-mongodb", "postgresql-row-level-security-multi-tenant-saas"]

[[extra.faqs]]
q = "Should I choose PostgreSQL or MySQL for a new project in 2026?"
a = "Choose PostgreSQL by default for new web apps, SaaS platforms, and backend APIs. It gives you transactional DDL migrations, richer SQL (CTEs, partial/expression indexes, RETURNING, JSONB with GIN indexing), native Row-Level Security, and extensions like pgvector and PostGIS. Choose MySQL when your team or legacy ecosystem already standardizes on it or when InnoDB's update-in-place clustered primary-key layout matches an update-heavy OLTP workload."

[[extra.faqs]]
q = "What is the biggest practical difference between PostgreSQL and MySQL?"
a = "Two differences show up immediately in production: (1) PostgreSQL supports transactional DDL (a failed migration rolls back cleanly), whereas MySQL implicitly commits before DDL statements, leaving half-applied migrations on failure; (2) PostgreSQL uses heap tables with append-only MVCC (requiring VACUUM tuning), whereas MySQL InnoDB clusters rows directly in the primary key B-tree and overwrites in place using undo logs."

[[extra.faqs]]
q = "Is PostgreSQL slower than MySQL?"
a = "No—for almost all typical web and SaaS workloads, query latency is determined by schema design, indexing, and connection pooling rather than engine choice. MySQL InnoDB can have an edge on very high-churn single-row primary-key updates (avoiding index write amplification), while PostgreSQL excels at complex joins, analytics, JSONB queries, and partial indexes."

[[extra.faqs]]
q = "Does MySQL have Row-Level Security (RLS) like PostgreSQL?"
a = "No. PostgreSQL has native Row-Level Security policies enforced by the engine per role and session variable. In MySQL, multi-tenant isolation must be enforced in application queries, views, or separate schemas/databases."
+++

**Choose PostgreSQL by default for almost every new backend, SaaS product, or API.** Transactional migrations, strict SQL semantics, `JSONB` with GIN indexes, partial indexes, `INSERT ... RETURNING`, and native Row-Level Security remove entire classes of application bugs. **Choose MySQL when your organization already operates hardened MySQL/Vitess clusters, your app depends on a MySQL-native stack (like WordPress), or you run an extreme high-update OLTP workload where InnoDB's clustered primary key and undo-log MVCC beat Postgres's heap + `VACUUM` model.**

Across our multi-tenant and financial systems ([Colophon CMS](@/colophon/_index.md), [Payment Sandbox](@/payment-sandbox/_index.md), and [AI Operations Layer](@/ai-operations-layer/_index.md)), we standardized on PostgreSQL (with [SQLite](@/posts/sqlite-vs-postgresql-in-production.md) for single-node local services like Service Monitor). Below is the honest, failure-mode comparison of **PostgreSQL vs. MySQL**—including the exact places where MySQL's architecture still beats Postgres.

## PostgreSQL vs. MySQL at a glance

| Dimension | PostgreSQL | MySQL (InnoDB) |
|---|---|---|
| **DDL inside transactions** | **Yes** — failed migrations roll back cleanly (except `CREATE INDEX CONCURRENTLY`) | **No** — DDL triggers an implicit `COMMIT`, risking half-applied schema changes |
| **Storage & MVCC model** | Heap table + append-only tuple versions (needs autovacuum) | Clustered primary-key B-tree + undo logs (in-place updates, no table-wide `VACUUM`) |
| **Connection model** | Process-per-connection (needs [PgBouncer](@/posts/pgbouncer-and-postgresql-connection-pooling-guide.md) at high concurrency) | Thread-per-connection (handles more idle connections natively) |
| **Row-Level Security (RLS)** | **Native** (`CREATE POLICY ...`) | Not built-in |
| **JSON & semi-structured data** | Binary `JSONB` with full **GIN indexing** & containment (`@>`) | `JSON` type; indexing requires generated columns or multi-valued indexes |
| **Partial & expression indexes** | Full native support (`WHERE status = 'pending'`) | No partial indexes (only functional/expression indexes in 8.0+) |
| **`INSERT/UPDATE ... RETURNING`** | Native across `INSERT`, `UPDATE`, `DELETE` | Not supported on `INSERT`/`UPDATE` |
| **Extensions ecosystem** | Rich (`PostGIS`, `pgvector`, `pg_trgm`, `pg_stat_statements`) | Minimal compared to Postgres |
| **Replication & sharding** | Streaming + logical replication; managed scale via Citus/Neon | Battle-tested binlog replication + Vitess / PlanetScale horizontal sharding |

## Four concrete failure modes that separate them

### 1. A migration fails halfway through a deploy
Suppose a migration adds a column, backfills values, and adds a `CHECK` constraint—and step 3 fails because of unexpected production data.
- **PostgreSQL:** The entire migration runs inside `BEGIN ... COMMIT`. Step 3 fails, PostgreSQL rolls back steps 1 and 2 automatically, and your schema stays clean.
- **MySQL:** `ALTER TABLE` causes an **implicit commit**. Step 1 already committed permanently; now your database is stuck in a half-migrated state that requires manual cleanup before you can redeploy.

### 2. Multi-tenant isolation and double-entry integrity
In a multi-tenant SaaS or ledger, relying only on developers remembering `WHERE tenant_id = ?` in every query eventually leaks data.
- **PostgreSQL** lets you enforce [Row-Level Security](@/posts/postgresql-row-level-security-multi-tenant-saas.md) directly on tables and enforce immutable [double-entry accounting invariants with triggers](@/posts/double-entry-accounting-postgresql-triggers.md) plus `CHECK` constraints and `EXCLUDE` constraints (preventing overlapping bookings or maintenance windows at the database level).
- **MySQL** has `CHECK` constraints (since 8.0.16) and triggers, but lacks native RLS and exclusion constraints.

### 3. Write amplification and `VACUUM` under heavy updates (where MySQL InnoDB shines)
Be honest about PostgreSQL's biggest architectural trade-off: **MVCC tuple versioning.**
- When you `UPDATE` a row in PostgreSQL, Postgres writes a *new version* of that row in the heap and marks the old one dead. If a table has 6 secondary indexes and you update an indexed column frequently (like a `last_seen_at` counter or job status), every update can touch multiple indexes unless it qualifies for a **HOT (Heap-Only Tuple)** update—and `autovacuum` must clean up dead tuples continuously to avoid bloat and transaction-ID wraparound.
- **MySQL InnoDB** stores rows directly inside the primary-key B-tree and keeps old versions in a separate **undo log**, while secondary indexes store the *primary key* rather than a physical heap pointer. Updating a non-indexed column does not force secondary index churn or table-wide vacuum sweeps. (The flip side: every secondary index lookup in InnoDB has to traverse the primary key B-tree, and random UUIDv4 primary keys cause severe page splits—use UUIDv7 or `BIGINT` in MySQL!)

### 4. High connection counts without a pooler
- **PostgreSQL** forks an OS process per client connection (roughly 5–10 MB RAM each plus snapshot overhead across hundreds of active connections). In production, you almost always put **PgBouncer** or a built-in pooler in front of Postgres once you exceed a few dozen concurrent app instances.
- **MySQL** uses threads per connection, which has lower per-connection memory overhead out of the box (though connection pooling is still good practice in both).

## Practical SQL differences developers hit on day one

```sql
-- PostgreSQL: atomic upsert + return the saved row in one round-trip
INSERT INTO idempotency_keys (tenant_id, key, status)
VALUES ($1, $2, 'in_progress')
ON CONFLICT (tenant_id, key) DO NOTHING
RETURNING key;

-- PostgreSQL: partial index that only indexes active jobs (tiny & fast)
CREATE INDEX idx_jobs_pending
ON jobs (run_at)
WHERE status = 'pending';
```

In MySQL, you cannot index only `WHERE status = 'pending'`, and `INSERT IGNORE` / `ON DUPLICATE KEY UPDATE` has no `RETURNING` clause—requiring an extra `SELECT` round-trip or workaround.

## When to choose which

**Choose PostgreSQL if:**
- You are starting a greenfield web app, SaaS, API, ledger, or AI/RAG backend.
- You want transactional migrations, strict defaults, `JSONB` indexing, partial indexes, or Row-Level Security.
- You want one database to cover relational data, full-text search (`tsvector`), geospatial (`PostGIS`), or vectors (`pgvector`) without adding extra datastores prematurely. (Also compare [PostgreSQL vs MongoDB](@/posts/postgresql-vs-mongodb.md).)

**Choose MySQL if:**
- Your team already runs MySQL/Aurora/Vitess with mature observability, backup drills, and runbooks.
- You are integrating with a MySQL-first ecosystem (WordPress, Magento, legacy PHP/Java platforms).
- You run an extremely high-churn, primary-key-lookup OLTP service and want InnoDB's in-place update/undo-log behavior without tuning PostgreSQL `autovacuum`.

## Frequently asked questions

**Should I choose PostgreSQL or MySQL for a new project in 2026?**
Choose PostgreSQL by default for new web apps, SaaS platforms, and backend APIs. It gives you transactional DDL migrations, richer SQL (CTEs, partial/expression indexes, `RETURNING`, `JSONB` with GIN indexing), native Row-Level Security, and extensions like `pgvector` and `PostGIS`. Choose MySQL when your team or legacy ecosystem already standardizes on it or when InnoDB's update-in-place clustered primary-key layout matches an update-heavy OLTP workload.

**What is the biggest practical difference between PostgreSQL and MySQL?**
Two differences show up immediately in production: (1) PostgreSQL supports transactional DDL (a failed migration rolls back cleanly), whereas MySQL implicitly commits before DDL statements, leaving half-applied migrations on failure; (2) PostgreSQL uses heap tables with append-only MVCC (requiring `VACUUM` tuning), whereas MySQL InnoDB clusters rows directly in the primary key B-tree and overwrites in place using undo logs.

**Is PostgreSQL slower than MySQL?**
No—for almost all typical web and SaaS workloads, query latency is determined by schema design, indexing, and connection pooling rather than engine choice. MySQL InnoDB can have an edge on very high-churn single-row primary-key updates (avoiding index write amplification), while PostgreSQL excels at complex joins, analytics, `JSONB` queries, and partial indexes.

**Does MySQL have Row-Level Security (RLS) like PostgreSQL?**
No. PostgreSQL has native Row-Level Security policies enforced by the engine per role and session variable. In MySQL, multi-tenant isolation must be enforced in application queries, views, or separate schemas/databases.
