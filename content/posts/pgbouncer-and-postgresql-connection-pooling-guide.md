+++
title = "PgBouncer & PostgreSQL connection pooling: transaction vs session mode"
description = "How PgBouncer stops 'too many clients already' in PostgreSQL: port 6432 vs 5432, transaction vs session pooling, prepared statements, RLS, and locks."
date = 2026-12-05T10:50:00-05:00

[taxonomies]
tags = ["postgres", "databases", "reliability", "architecture"]

[extra]
kind = "guide"
seo_title = "PgBouncer & Postgres Connection Pooling: Real Prod Traps"
related = ["postgresql-advisory-locks-and-deadlock-prevention", "postgresql-row-level-security-multi-tenant-saas", "rust-axum-tokio-sqlx-production-guide"]

[[extra.faqs]]
q = "What does PgBouncer do for PostgreSQL?"
a = "PgBouncer is a lightweight connection pooler that sits between your application servers and PostgreSQL. Instead of opening hundreds or thousands of expensive OS processes directly on Postgres, your apps connect to PgBouncer (commonly on port 6432), which multiplexes them over a small, bounded pool of real PostgreSQL server connections on port 5432."

[[extra.faqs]]
q = "What is the default PostgreSQL port vs PgBouncer port?"
a = "PostgreSQL listens on TCP port 5432 by default. PgBouncer conventionally listens on TCP port 6432 (though managed hosts like Neon expose pooled endpoints on port 5432 with a -pooler hostname suffix)."

[[extra.faqs]]
q = "Should I use PgBouncer transaction pooling or session pooling?"
a = "Use transaction pooling for web APIs, serverless functions, and high-concurrency services—it multiplexes hundreds of idle clients onto a small pool of Postgres connections. Use a direct connection or session pooling only for workloads that genuinely require session state such as LISTEN/NOTIFY, session-level advisory locks, or migrations."

[[extra.faqs]]
q = "Why do prepared statements or SET variables break with PgBouncer transaction pooling?"
a = "In transaction pooling mode, PgBouncer can hand a different backend Postgres connection to each new transaction. Session-scoped state—like SET app.tenant_id, session advisory locks, or legacy protocol-level prepared statements on older PgBouncer versions—either disappears on the next transaction or leaks into another client's request."
+++

Sooner or later, every growing PostgreSQL app wakes up to this exact error:

```text
FATAL: sorry, too many clients already
FATAL: remaining connection slots are reserved for roles with the SUPERUSER attribute
```

Unlike thread-based servers, **PostgreSQL spawns a dedicated OS process for every client connection.** Even an idle connection consumes several megabytes of RAM plus snapshot bookkeeping overhead. Open 400 connections across 20 app containers or serverless workers against a small Postgres instance (`max_connections = 100`), and the database either rejects new traffic or thrashes CPU on context switches.

**PgBouncer** solves this by sitting in front of Postgres (conventionally on **port `6432`**, while Postgres itself listens on **port `5432`**), accepting thousands of lightweight client connections, and multiplexing them over a small, fixed pool of real Postgres backends.

The catch: turning on PgBouncer in **transaction pooling mode** quietly breaks four PostgreSQL features unless you know what changes. Here is how PgBouncer works, how to size it, and the exact traps we guard against across our Postgres services.

## Transaction vs. Session vs. Statement pooling

| Mode | When PgBouncer returns a server connection to the pool | Multiplexing efficiency | Breaks session features? |
|---|---|---|---|
| **Session** | Only when the client disconnects | Low (1:1 while connected) | No — behaves like direct Postgres |
| **Transaction** *(recommended for web APIs)* | Immediately after `COMMIT` / `ROLLBACK` | **Very high** (1,000 app clients → 25 DB connections) | **Yes** — session `SET`, `LISTEN/NOTIFY`, session advisory locks, temp tables |
| **Statement** | After every single SQL statement | Extreme | Breaks multi-statement transactions (`BEGIN ... COMMIT`) — almost never use |

## The four PostgreSQL features that break under Transaction Pooling

If you switch an app from direct port `5432` to PgBouncer (or Neon's `-pooler` endpoint) in **transaction mode**, check these four items immediately:

### 1. Session-level `SET` leaks across tenants
If you set a multi-tenant [Row-Level Security](@/posts/postgresql-row-level-security-multi-tenant-saas.md) variable with `SET app.tenant_id = '...'`, that variable stays attached to the underlying Postgres backend process when PgBouncer hands it to the *next* request—potentially leaking Tenant A's context into Tenant B's query!

**Fix:** Always scope session variables to the current transaction with `SET LOCAL` or `set_config('app.tenant_id', $1, true)` inside `BEGIN ... COMMIT`.

### 2. Session advisory locks (`pg_advisory_lock`) stick or unlock on the wrong connection
Calling `pg_advisory_lock(key)` in transaction mode locks on Backend A, then your later `pg_advisory_unlock(key)` runs on Backend B and silently returns `false` while Backend A stays locked indefinitely!

**Fix:** Always use **transaction-scoped** `pg_advisory_xact_lock(key)` inside a transaction (see our full [PostgreSQL advisory locks & PgBouncer traps](@/posts/postgresql-advisory-locks-and-deadlock-prevention.md) guide).

### 3. `LISTEN / NOTIFY` and migrations need a direct (unpooled) connection
- **`LISTEN / NOTIFY`** (such as `sqlx::PgListener`) requires a persistent dedicated backend connection—it cannot work through transaction pooling. Route your listener to the direct non-pooled database URL (and remember to handle reconnect gaps with [`try_recv()`](@/posts/sqlx-pglistener-silently-drops-notifications.md)).
- **Schema migrations** should also connect directly (non-pooled) so migration locks and session settings behave predictably.

### 4. Protocol-level prepared statements
Historically, PgBouncer transaction pooling broke named prepared statements (producing `prepared statement "sqlx_s_1" already exists` or `does not exist`).
- **PgBouncer 1.21+** added native protocol-level prepared statement tracking (`max_prepared_statements > 0`).
- If you run an older PgBouncer or a managed pooler that disables them, disable client statement caching (e.g., `PgConnectOptions::statement_cache_capacity(0)` in `sqlx`, or `?pgbouncer=true` in Prisma).

## Minimal production `pgbouncer.ini`

```ini
[databases]
app = host=127.0.0.1 port=5432 dbname=app

[pgbouncer]
listen_addr = 127.0.0.1
listen_port = 6432
auth_type = scram-sha-256
auth_file = /etc/pgbouncer/userlist.txt

pool_mode = transaction
max_client_conn = 1000
default_pool_size = 25
reserve_pool_size = 5
reserve_pool_timeout = 3

; Enable prepared statement support (PgBouncer 1.21+)
max_prepared_statements = 100

; Reap stuck connections cleanly
server_idle_timeout = 300
query_wait_timeout = 10
```

## Two-layer pooling: app pool + PgBouncer (and sizing math)

Even with PgBouncer in front, **still bound your application-side pool** (like `sqlx::PgPoolOptions`) and keep transactions short—never hold a database transaction open across an outbound HTTP call or slow file upload (see [Rust Axum + Tokio + SQLx concurrency traps](@/posts/rust-axum-tokio-sqlx-production-guide.md)).

A reliable starting formula for `default_pool_size` on PgBouncer:
- Start around **`2 × CPU cores` to `4 × CPU cores`** on the Postgres primary (commonly **15–40** real server connections for a 4–8 vCPU Postgres box), not `500`.
- Remember: **fewer active Postgres connections doing fast work almost always achieves higher throughput and lower p99 latency than 300 connections fighting over locks and CPU cache.**
- Keep `sum(default_pool_size across all databases) + superuser/migration headroom < Postgres max_connections`.

### Checking pool saturation live

Connect to PgBouncer's built-in admin console (`psql -p 6432 -U pgbouncer pgbouncer`) and run:

```sql
SHOW POOLS;
```

Watch **`cl_waiting`** (clients waiting for a backend) and **`maxwait`** (longest queue wait in seconds). If `cl_waiting` climbs while Postgres CPU is low, inspect `pg_stat_activity` for long-running queries or `idle in transaction` connections holding backends hostage.

## Frequently asked questions

**What does PgBouncer do for PostgreSQL?**
PgBouncer is a lightweight connection pooler that sits between your application servers and PostgreSQL. Instead of opening hundreds or thousands of expensive OS processes directly on Postgres, your apps connect to PgBouncer (commonly on port `6432`), which multiplexes them over a small, bounded pool of real PostgreSQL server connections on port `5432`.

**What is the default PostgreSQL port vs. PgBouncer port?**
PostgreSQL listens on TCP port `5432` by default. PgBouncer conventionally listens on TCP port `6432` (though managed hosts like Neon expose pooled endpoints on port `5432` with a `-pooler` hostname suffix).

**Should I use PgBouncer transaction pooling or session pooling?**
Use transaction pooling for web APIs, serverless functions, and high-concurrency services—it multiplexes hundreds of idle clients onto a small pool of Postgres connections. Use a direct connection or session pooling only for workloads that genuinely require session state such as `LISTEN`/`NOTIFY`, session-level advisory locks, or migrations.

**Why do prepared statements or `SET` variables break with PgBouncer transaction pooling?**
In transaction pooling mode, PgBouncer can hand a different backend Postgres connection to each new transaction. Session-scoped state—like `SET app.tenant_id`, session advisory locks, or legacy protocol-level prepared statements on older PgBouncer versions—either disappears on the next transaction or leaks into another client's request.
