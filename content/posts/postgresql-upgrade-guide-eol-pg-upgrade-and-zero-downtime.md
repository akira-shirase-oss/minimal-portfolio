+++
title = "PostgreSQL 13 end of life & major version upgrade checklist"
description = "PostgreSQL 13 EOL date (November 13, 2025), the official 5-year support schedule, pg_upgrade vs logical replication, and traps that break upgrades."
date = 2026-12-05T11:40:00-05:00

[taxonomies]
tags = ["postgres", "databases", "reliability", "security"]

[extra]
noindex = true
kind = "guide"
seo_title = "PostgreSQL 13 End of Life & Safe Major Upgrade Checklist"
related = ["postgresql-indexing-explain-analyze-and-vacuum-guide", "neon-postgres-migrations-without-superuser", "docker-compose-guide-and-postgres-docker-setup"]

[[extra.faqs]]
q = "When is the PostgreSQL 13 end of life (EOL) date?"
a = "PostgreSQL 13 reached official community end of life on November 13, 2025. It no longer receives security patches or bug fixes from the PostgreSQL Global Development Group—any workload still on PG 13 should upgrade to PostgreSQL 16 or 17."

[[extra.faqs]]
q = "How long is each PostgreSQL major version supported?"
a = "The PostgreSQL community supports each major version for 5 years from its initial release, with a final minor release in November of its fifth year (for example: PG 14 EOL is November 2026, PG 15 is November 2027, PG 16 is November 2028, and PG 17 is November 2029)."

[[extra.faqs]]
q = "What is the fastest way to upgrade PostgreSQL major versions?"
a = "For short maintenance windows (seconds to a few minutes), pg_upgrade --link upgrades in place without copying table data files. For near-zero-downtime upgrades on large busy databases, use PostgreSQL logical replication to stream changes to a new PG 16/17 primary and cut over cleanly."

[[extra.faqs]]
q = "Why do queries slow down right after a PostgreSQL major version upgrade?"
a = "pg_upgrade does not transfer optimizer statistics (pg_statistic) to the new cluster. Until you run vacuumdb --all --analyze-in-stages (or ANALYZE), the query planner operates blind and may pick slow sequential scans."
+++

**PostgreSQL 13 reached official end of life on November 13, 2025** (and **PostgreSQL 14 reached EOL in November 2026**). Once a major version crosses EOL, the PostgreSQL Global Development Group stops shipping security fixes and data-corruption patches for it—and managed hosts eventually force-upgrade clusters on their own schedule rather than yours.

The good news: jumping straight from PostgreSQL 13 or 14 to **PostgreSQL 16 or 17** works in one step (`pg_upgrade` and logical replication both support multi-version jumps). The catch is that four post-upgrade traps routinely surprise teams who only test the command syntax on an empty database.

Here is the PostgreSQL support timeline, how to choose between `pg_upgrade`, `pg_dump`, and logical replication, and the exact checklist we use before touching any database upgrade.

## PostgreSQL major version EOL schedule (5-year policy)

| Major Version | Initial Release | Community EOL Date | Status (as of late 2026) |
|---|---|---|---|
| **PostgreSQL 13** | Sep 2020 | **November 13, 2025** | **EOL — upgrade immediately** |
| **PostgreSQL 14** | Sep 2021 | **November 12, 2026** | **EOL — upgrade immediately** |
| **PostgreSQL 15** | Oct 2022 | November 11, 2027 | Supported |
| **PostgreSQL 16** | Sep 2023 | November 9, 2028 | Supported (widely adopted) |
| **PostgreSQL 17** | Sep 2024 | November 8, 2029 | Supported (recommended target) |

*(Note: Some cloud vendors offer paid extended support past community EOL, but staying on an actively supported major version keeps your extensions, security patches, and hosting costs clean.)*

## Choosing your upgrade path (3 options)

| Method | Expected downtime | Best for | Main watch-out |
|---|---|---|---|
| **`pg_dump` / `pg_restore`** | Minutes to hours | Small DBs (< 10–20 GB), Docker dev/staging upgrades | Slow on large datasets; rebuilds all indexes from scratch |
| **`pg_upgrade --link`** | Seconds to ~2 minutes | Self-hosted VPS/VM databases (20 GB–2 TB) that can afford a brief maintenance window | Modifies old data files in place—**take a verified backup/snapshot first!** |
| **Logical replication cutover** | Seconds (DNS / pooler switch) | High-traffic production SaaS needing near-zero downtime and instant rollback | Requires primary keys (`REPLICA IDENTITY`) on tables; sequences must be synced manually at cutover! |

## Pre-upgrade checks (run before maintenance window)

Always run `pg_upgrade --check` dry-run first—it verifies compatibility without modifying data:

```bash
/usr/lib/postgresql/17/bin/pg_upgrade \
  --old-bindir=/usr/lib/postgresql/13/bin \
  --new-bindir=/usr/lib/postgresql/17/bin \
  --old-datadir=/var/lib/postgresql/13/main \
  --new-datadir=/var/lib/postgresql/17/main \
  --check
```

Check these four blockers before scheduling the cutover:
1. **Extensions installed on the target binary:** Every extension (`pg_stat_statements`, `pgcrypto`, `pgvector`, `PostGIS`) must be installed for the *new* Postgres version before `pg_upgrade` runs.
2. **Removed or tightened defaults since PG 13:**
   - **PG 14:** `password_encryption` switched default from `md5` to **`scram-sha-256`**. Verify your app drivers (`sqlx`, `psycopg`, `pg`, PgBouncer `auth_type`) support SCRAM-SHA-256!
   - **PG 15:** `PUBLIC` lost default `CREATE` privilege on the `public` schema (`REVOKE CREATE ON SCHEMA public FROM PUBLIC`). Non-owner app or migrator roles that relied on implicit `CREATE` in `public` need explicit grants (the same non-superuser boundary we hit in [Neon Postgres migrations](@/posts/neon-postgres-migrations-without-superuser.md)).
3. **Docker users:** Never change `image: postgres:13` to `postgres:17` in place on the same volume—PG 17 will refuse to start against a PG 13 data directory! Dump cleanly with `pg_dump -Fc`, mount a fresh volume for PG 17, and `pg_restore` (see our [Docker Compose + Postgres guide](@/posts/docker-compose-guide-and-postgres-docker-setup.md)).
4. **Full verified backup + restore drill:** Test restoring your pre-upgrade backup onto a scratch machine *before* running `pg_upgrade --link`.

## Four post-upgrade traps that bite teams in production

### 1. Skipping `ANALYZE` after `pg_upgrade` (instant query slowdown)
`pg_upgrade` copies tables and indexes, **not** query planner statistics. Right after the new cluster starts, queries can suddenly jump from 2 ms to 2,000 ms because Postgres assumes every table is empty and picks terrible join orders.

Run staged analysis immediately after boot:

```bash
/usr/lib/postgresql/17/bin/vacuumdb --all --analyze-in-stages
```

(`--analyze-in-stages` computes quick coarse stats in seconds so traffic recovers fast, then refines them cleanly—see our [indexing & VACUUM guide](@/posts/postgresql-indexing-explain-analyze-and-vacuum-guide.md).)

### 2. OS `glibc` collation drift (silent index corruption!)
If your PostgreSQL upgrade also moves to a newer Linux OS (e.g., Debian 11 → Debian 12 or Ubuntu 20.04 → 24.04), `glibc` sorting rules for UTF-8 text changed. Existing B-tree indexes on `TEXT`/`VARCHAR` columns can silently return missing rows or fail unique constraints!

Check for collation mismatches and rebuild affected text indexes (`REINDEX INDEX CONCURRENTLY ...` or `REINDEX DATABASE`):

```sql
SELECT datname, datcollversion, pg_database_collation_actual_version(oid)
FROM pg_database
WHERE datcollversion IS DISTINCT FROM pg_database_collation_actual_version(oid);
```

### 3. Forgetting sequence sync on logical replication cutovers
PostgreSQL logical replication replicates table rows—**not `SERIAL`/`IDENTITY` sequence values** (unless using PG 19+ sequence sync). If you cut over to the new primary without syncing sequences, the very first `INSERT` fails with `duplicate key value violates unique constraint`. Capture and `setval(...)` every sequence right after pausing writes on the old primary.

### 4. Connection pooler & driver mismatch
If [PgBouncer](@/posts/pgbouncer-and-postgresql-connection-pooling-guide.md) sits in front of Postgres, confirm `auth_type = scram-sha-256` and upgrade PgBouncer alongside Postgres so protocol-level prepared statements and TLS settings stay aligned.

## Frequently asked questions

**When is the PostgreSQL 13 end of life (EOL) date?**
PostgreSQL 13 reached official community end of life on November 13, 2025. It no longer receives security patches or bug fixes from the PostgreSQL Global Development Group—any workload still on PG 13 should upgrade to PostgreSQL 16 or 17.

**How long is each PostgreSQL major version supported?**
The PostgreSQL community supports each major version for 5 years from its initial release, with a final minor release in November of its fifth year (for example: PG 14 EOL is November 2026, PG 15 is November 2027, PG 16 is November 2028, and PG 17 is November 2029).

**What is the fastest way to upgrade PostgreSQL major versions?**
For short maintenance windows (seconds to a few minutes), `pg_upgrade --link` upgrades in place without copying table data files. For near-zero-downtime upgrades on large busy databases, use PostgreSQL logical replication to stream changes to a new PG 16/17 primary and cut over cleanly.

**Why do queries slow down right after a PostgreSQL major version upgrade?**
`pg_upgrade` does not transfer optimizer statistics (`pg_statistic`) to the new cluster. Until you run `vacuumdb --all --analyze-in-stages` (or `ANALYZE`), the query planner operates blind and may pick slow sequential scans.
