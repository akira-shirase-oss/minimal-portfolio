+++
title = "How to isolate PostgreSQL for AI coding agents without breaking staging"
description = "Give AI coding agents fast, disposable PostgreSQL databases with template cloning, immutable migration checksums, non-superuser CI checks, and safe Docker."
date = 2026-11-23T12:15:00-05:00
updated = 2026-12-05

[taxonomies]
tags = ["postgres", "ai", "security", "reliability"]

[extra]
seo_title = "Isolating PostgreSQL for AI Coding Agents Safely"
kind = "guide"
related = ["postgres-mcp-server-safe-ai-agent-database-access", "neon-postgres-migrations-without-superuser", "zero-downtime-postgresql-migrations-not-null-and-lock-timeout"]

[[extra.faqs]]
q = "Why is giving an AI coding agent access to a shared staging PostgreSQL database dangerous?"
a = "When debugging a failing migration or test, coding agents routinely run destructive resets (DROP SCHEMA public CASCADE, TRUNCATE) or edit existing migration files in place. Isolating every agent to a local disposable Postgres container or ephemeral branch prevents accidental data wipes and migration drift."

[[extra.faqs]]
q = "How do you give parallel AI agent worktrees isolated PostgreSQL databases fast?"
a = "Create and migrate one template database once, then clone a fresh database per test run with CREATE DATABASE test_xyz TEMPLATE app_test_template (takes ~15 ms) or use sqlx::test in Rust, which creates and drops isolated databases automatically."

[[extra.faqs]]
q = "How do you stop coding agents from editing already-applied SQL migration files?"
a = "Commit a migrations.sha256 checksum manifest alongside your SQL migrations and verify sha256sum -c migrations/migrations.sha256 in CI (and in a Claude Code PreToolUse hook). Any edit to an existing migration fails immediately before commit."

[[extra.faqs]]
q = "Why should AI-authored migrations be tested as a non-superuser role in CI?"
a = "Local Docker Postgres runs as superuser postgres, hiding statements that managed hosts like Neon refuse (custom ALTER ... SET parameters, SCRAM verifier passwords, ALTER OWNER TO without SET/INHERIT). Testing as a non-superuser CREATEROLE owner catches those refusals in CI."
+++

Let an AI coding agent run tests against a shared staging PostgreSQL database and two things happen within an hour: it runs `DROP SCHEMA public CASCADE` while trying to fix a migration error, or it edits an already-applied migration file in place so every real staging and production database refuses to boot.

We hit both failure modes across our parallel agent sessions on [Colophon CMS](@/colophon/_index.md), [Service Monitor](@/service-monitor/_index.md), and [Payment Sandbox](@/payment-sandbox/_index.md)—including a real incident where an in-place edit to migration `0018` broke compatibility for any database that had already applied the original file.

Isolating PostgreSQL for AI coding agents (Claude Code, Codex, Cursor) takes less than an hour to set up and removes an entire class of "who broke staging?" outages. Here are the **four mechanical walls**—with copy-ready Docker, Rust, Bash, and CI code.

## The four isolation walls at a glance

| Wall | What it stops | Enforcement mechanism |
|---|---|---|
| **1. Local-only disposable Postgres** | Agent wiping or reading staging/production data | Zero staging/prod `DATABASE_URL` in `.env` or shell; local `127.0.0.1` tmpfs container |
| **2. Ephemeral DB per test / worktree** | Parallel agents colliding on shared rows & chasing phantom failures | `CREATE DATABASE ... TEMPLATE` (~15 ms) or `sqlx::test` |
| **3. Immutable migration checksums** | Agent editing `0018_...sql` in place instead of writing `0019_...sql` | Committed `migrations.sha256` checked in CI + `PreToolUse` hook |
| **4. Non-superuser `CREATEROLE` CI check** | Agent writing superuser-only SQL that passes Docker and fails on Neon | Dedicated CI job migrating as non-superuser owner + runtime role |

## Wall 1: Disposable, RAM-backed local Postgres container for agents

Keep staging and production connection strings completely out of the workspace `.env`, `~/.zshrc`, and test fixtures. Give local agents a fast, disposable `tmpfs`-backed Postgres container bound strictly to loopback (`127.0.0.1`)—resetting takes 2 seconds and never touches a real disk or remote host:

```yaml
# compose.agent-db.yaml (throwaway local Postgres for coding agents & tests)
services:
  agent-pg:
    image: postgres:17.2-alpine
    ports:
      - "127.0.0.1:5439:5432"
    environment:
      POSTGRES_USER: dev_admin
      POSTGRES_PASSWORD: local_agent_only_password
      POSTGRES_DB: app_dev
    # In-memory tmpfs makes full test suites & migrations 3-5x faster
    tmpfs:
      - /var/lib/postgresql/data
    command:
      - "postgres"
      - "-c"
      - "fsync=off"
      - "-c"
      - "full_page_writes=off"
      - "-c"
      - "statement_timeout=15000"
      - "-c"
      - "lock_timeout=5000"
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U dev_admin -d app_dev"]
      interval: 2s
      timeout: 2s
      retries: 15
```

Notice the deliberate port `5439` (not default `5432`) so an agent never collides with any other local database you have running, plus `statement_timeout=15000` so a runaway Cartesian join cancels itself in 15 seconds. (For durable local/VPS Postgres with persistent volumes, see our [Docker Compose + Postgres production guide](@/posts/docker-compose-guide-and-postgres-docker-setup.md).)

## Wall 2: One ephemeral database per test run (~15 ms cloning)

When two parallel agent worktrees—or 12 parallel Rust integration tests—share one `app_dev` database, Test A's `TRUNCATE users` wipes Test B's fixture mid-flight. The agent sees a flaky failure and starts "fixing" working production code!

### Option A: Built-in `#[sqlx::test]` in Rust

`sqlx::test` automatically creates a fresh, uniquely named database per test function, runs your migrations, injects a `PgPool`, and drops the database when the test passes:

```rust
#[sqlx::test(migrations = "./migrations")]
async fn cross_tenant_read_returns_zero_rows(pool: sqlx::PgPool) {
    // Runs in its own isolated PostgreSQL database — zero collisions!
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM documents")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(count, 0);
}
```

### Option B: Fast `TEMPLATE` cloning (any language: Node, Python, Go, Rust)

For non-`sqlx` stacks, migrate one template database once at suite startup, then clone it in ~15 milliseconds per test or agent worktree:

```sql
-- Once per test suite startup: apply all migrations to `app_test_template`
-- Then for each isolated test or worktree:
CREATE DATABASE test_worktree_8f3a1c TEMPLATE app_test_template;

-- Clean up afterward:
DROP DATABASE IF EXISTS test_worktree_8f3a1c WITH (FORCE);
```

## Wall 3: Lock applied migrations with a committed SHA-256 manifest

Never trust a line in `CLAUDE.md` alone to stop a coding agent from "tidying up" an existing SQL migration file. Enforce immutability mechanically with a committed checksum manifest:

```bash
# Generate or append after adding a NEW migration file:
(cd migrations && LC_ALL=C sha256sum [0-9]*.sql > migrations.sha256)
```

Verify it in CI—and catch both edited existing files *and* untracked migrations missing from the manifest:

```bash
#!/usr/bin/env bash
set -euo pipefail

cd migrations
# 1. Every previously committed migration must match byte-for-byte
sha256sum -c migrations.sha256

# 2. Every numbered .sql migration must be listed in migrations.sha256
for f in [0-9]*.sql; do
  if ! grep -Fq "  ${f}" migrations.sha256; then
    echo "ERROR: ${f} is missing from migrations/migrations.sha256" >&2
    exit 1
  fi
done
echo "Migration manifest verified."
```

*(Bonus: wire a `PreToolUse` Claude Code hook on `Edit|Write` that exits `2` whenever an agent tries to modify any file already recorded in `migrations.sha256`—see our [Claude Code hooks & subagents guide](@/posts/claude-code-subagents-hooks-and-github-workflows.md).)*

```python
# scripts/guard-migrations.py (Claude Code PreToolUse hook for Edit|Write)
import json, os, sys

payload = json.load(sys.stdin)
target = payload.get("tool_input", {}).get("file_path", "")
base = os.path.basename(target)

if "/migrations/" in target and base.endswith(".sql") and os.path.exists("migrations/migrations.sha256"):
    manifest = open("migrations/migrations.sha256").read()
    if f"  {base}\n" in manifest:
        print(f"BLOCKED: {base} is already in migrations.sha256. Create a new migration instead.", file=sys.stderr)
        sys.exit(2)
```

## Wall 4: Verify migrations as a non-superuser `CREATEROLE` owner in CI

Because local Docker Postgres connects as superuser `postgres`, an agent can happily write `CREATE FUNCTION ... SET app.tenant_id = ''` or `ALTER ROLE ... SUPERUSER`—passing 100% of local tests and failing instantly on managed Postgres hosts like Neon, RDS, or Cloud SQL that provide no superuser!

Add a 15-second non-superuser probe to CI (mirroring our [Neon Postgres non-superuser migration checks](@/posts/neon-postgres-migrations-without-superuser.md)):

```sql
-- Run once as container bootstrap superuser to simulate Neon's permission boundary:
CREATE ROLE ci_owner LOGIN PASSWORD 'ci_owner_pass' CREATEROLE;
CREATE ROLE ci_runtime LOGIN PASSWORD 'ci_runtime_pass' NOSUPERUSER NOBYPASSRLS;
CREATE DATABASE ci_nonsuper OWNER ci_owner;
```

Then run your entire migration + Row-Level Security attack suite connecting **only as `ci_owner`** (for migrations) and **`ci_runtime`** (for app queries)—never as `postgres`.

## Bonus: If an agent also queries databases via MCP

When connecting Claude Code or Cursor to PostgreSQL over the Model Context Protocol, keep read-only inspection strictly separated from local dev write access: create a dedicated `mcp_readonly` role with `default_transaction_read_only = on` and `statement_timeout = '5s'` (full SQL setup in our [Postgres MCP server safety guide](@/posts/postgres-mcp-server-safe-ai-agent-database-access.md)).

## Frequently asked questions

**Why is giving an AI coding agent access to a shared staging PostgreSQL database dangerous?**
When debugging a failing migration or test, coding agents routinely run destructive resets (`DROP SCHEMA public CASCADE`, `TRUNCATE`) or edit existing migration files in place. Isolating every agent to a local disposable Postgres container or ephemeral branch prevents accidental data wipes and migration drift.

**How do you give parallel AI agent worktrees isolated PostgreSQL databases fast?**
Create and migrate one template database once, then clone a fresh database per test run with `CREATE DATABASE test_xyz TEMPLATE app_test_template` (takes ~15 ms) or use `sqlx::test` in Rust, which creates and drops isolated databases automatically.

**How do you stop coding agents from editing already-applied SQL migration files?**
Commit a `migrations.sha256` checksum manifest alongside your SQL migrations and verify `sha256sum -c migrations/migrations.sha256` in CI (and in a Claude Code `PreToolUse` hook). Any edit to an existing migration fails immediately before commit.

**Why should AI-authored migrations be tested as a non-superuser role in CI?**
Local Docker Postgres runs as superuser `postgres`, hiding statements that managed hosts like Neon refuse (custom `ALTER ... SET` parameters, SCRAM verifier passwords, `ALTER OWNER TO` without `SET`/`INHERIT`). Testing as a non-superuser `CREATEROLE` owner catches those refusals in CI.
