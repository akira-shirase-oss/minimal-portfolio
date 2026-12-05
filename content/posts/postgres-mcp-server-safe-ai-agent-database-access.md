+++
title = "Postgres MCP server: connecting AI coding agents to PostgreSQL safely"
description = "How to run a Postgres MCP server safely with Claude Code or Cursor: read-only roles, statement timeouts, RLS isolation, and scoped tools vs raw SQL."
date = 2026-12-05T11:15:00-05:00

[taxonomies]
tags = ["postgres", "ai", "security", "architecture"]

[extra]
kind = "guide"
seo_title = "Postgres MCP Server: Safe AI Agent Database Access Guide"
related = ["how-to-build-an-mcp-server", "securing-mcp-servers-for-ai-agents", "isolating-postgresql-for-ai-coding-agents"]

[[extra.faqs]]
q = "What is a Postgres MCP server?"
a = "A Postgres MCP (Model Context Protocol) server connects an AI assistant or coding agent like Claude Code or Cursor to a PostgreSQL database so the model can inspect schemas, run queries, and verify migrations through structured tool calls instead of copy-pasting SQL by hand."

[[extra.faqs]]
q = "Is it safe to connect an AI agent directly to a production PostgreSQL database via MCP?"
a = "Never connect an AI agent to production with write or superuser credentials. If you allow production inspection at all, connect to a read replica using a dedicated read-only role with default_transaction_read_only = on, a strict statement_timeout (such as 5 seconds), and Row-Level Security or column-level views that exclude secrets and PII."

[[extra.faqs]]
q = "Should an MCP server expose raw SQL or scoped domain tools?"
a = "For local developer debugging on isolated dev databases, a read-only SQL MCP server is very useful. For production SaaS or multi-tenant apps, expose narrow domain tools (like create_draft_post or list_open_incidents) backed by typed API permissions rather than arbitrary SQL."

[[extra.faqs]]
q = "How do you stop a Postgres MCP query from locking up your database?"
a = "Enforce role-level timeouts directly inside PostgreSQL: ALTER ROLE mcp_readonly SET statement_timeout = '5s' and SET lock_timeout = '2s', cap returned rows in the MCP tool wrapper, and run against a read replica or local isolated copy."
+++

Giving Claude Code or Cursor a **Postgres MCP server** feels like magic the first time: instead of pasting table schemas and error logs into chat, the agent inspects `information_schema`, runs `EXPLAIN (ANALYZE, BUFFERS)`, and catches a missing index in ten seconds.

It stops feeling magical the moment an agent—or a prompt injection hidden inside a user-submitted support ticket—runs `UPDATE users SET ...` without a `WHERE` clause or triggers a 90-second Cartesian join on your primary database.

The rule is simple: **never rely on the system prompt to stop a bad query. Enforce every boundary inside PostgreSQL itself.** Here is the exact least-privilege setup for running a Postgres MCP server safely, plus when to replace raw-SQL MCP with scoped domain tools (the model we built in [Colophon CMS](@/colophon/_index.md)).

## The two kinds of Postgres MCP access (do not mix them)

| Pattern | Best for | What the agent can call | Safe against prompt injection? |
|---|---|---|---|
| **1. Raw SQL MCP (read-only)** | Local dev debugging, staging inspection, read-replica analytics | `list_tables`, `describe_table`, `read_query` (strictly `READ ONLY`) | **Only if** role-level `READ ONLY`, timeouts, and PII views are enforced in Postgres |
| **2. Scoped Domain MCP (recommended for apps)** | Production CMS, dashboards, SaaS workflows (e.g., [Colophon's remote MCP](@/posts/running-our-cms-website-on-itself-through-mcp.md)) | `create_draft`, `list_entries`, `explain_balance` — **no raw SQL at all** | **Much stronger** — every action passes app authz, validation, and human approval gates |

## Step 1: Create a locked-down `mcp_readonly` role in PostgreSQL

Never pass your `DATABASE_URL` (the app owner or `postgres` superuser) into an MCP config. Create a dedicated role whose permissions and timeouts are enforced by the database engine itself:

```sql
CREATE ROLE mcp_readonly LOGIN PASSWORD 'use-a-long-random-secret';

-- Hard database-enforced guardrails (cannot be overridden by prompt injection)
ALTER ROLE mcp_readonly SET default_transaction_read_only = on;
ALTER ROLE mcp_readonly SET statement_timeout = '5s';
ALTER ROLE mcp_readonly SET lock_timeout = '2s';
ALTER ROLE mcp_readonly SET idle_in_transaction_session_timeout = '10s';

-- Grant ONLY what the agent actually needs
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO mcp_readonly;
GRANT SELECT ON TABLE orders, products, monitor_checks TO mcp_readonly;
```

Notice what we **did not** run: `GRANT SELECT ON ALL TABLES IN SCHEMA public`. Explicitly allowlisting tables keeps `sessions`, `api_keys`, `password_hashes`, `webhook_secrets`, and raw customer PII tables completely unreadable to the MCP role.

If the agent needs to inspect part of a sensitive table (say, `users.id` and `users.created_at` without `email` or `password_hash`), grant `SELECT` on a **safe view** instead of the base table.

## Step 2: Add four guardrails inside the MCP server wrapper

Even with a read-only role, wrap every query in your MCP tool handler with explicit bounds (see [how to build an MCP server](@/posts/how-to-build-an-mcp-server.md) and [securing MCP servers for AI agents](@/posts/securing-mcp-servers-for-ai-agents.md)):

1. **Enforce a hard row & byte cap** (e.g., max 200 rows / 64 KB JSON response) so a `SELECT * FROM events` cannot blow up the agent's context window or exhaust RAM.
2. **Wrap every call in `BEGIN TRANSACTION READ ONLY` and `ROLLBACK`** as defense-in-depth—even if someone accidentally points the MCP server at a writable role, `READ ONLY` rejects writes immediately.
3. **Log every tool call with timing and row count** to `stderr` (never `stdout` on STDIO MCP servers, or you corrupt JSON-RPC framing!) or an honest audit timeline (like [AI Operations Layer](@/ai-operations-layer/_index.md)).
4. **Never point local coding agents at shared staging or production** when they need write access to test migrations. Spin up an isolated local database per repo or container instead—see [isolating PostgreSQL for AI coding agents](@/posts/isolating-postgresql-for-ai-coding-agents.md) and [Docker Compose + Postgres setup](@/posts/docker-compose-guide-and-postgres-docker-setup.md).

## Step 3: Why production apps should expose domain MCP tools, not raw SQL

When we built remote MCP support into [Colophon CMS](@/colophon/_index.md) (`colophonapp.404human.dev/mcp`), we deliberately did **not** expose PostgreSQL directly to Claude or other MCP clients.

Instead, the MCP server sits behind our Rust API and OAuth 2.1 PKCE ([OAuth PKCE guide](@/posts/oauth-pkce-explained-with-code.md)) and exposes narrow, audited content tools:
- **Draft-only agent scopes:** an AI assistant can create or update drafts, never silently publish live production pages without a human approval boundary.
- **Database RLS stays active:** every tool call still runs under the caller's tenant scope via [PostgreSQL Row-Level Security](@/posts/postgresql-row-level-security-multi-tenant-saas.md).
- **Rate limits & body caps apply identically** to AI agents and human API clients—preventing a looping agent from turning into a noisy neighbor ([measured isolation](@/posts/noisy-agent-measured-isolation.md)).

## Quick safety checklist before enabling any Postgres MCP server

- [ ] Dedicated `mcp_readonly` role (never superuser, never migration owner, never `BYPASSRLS`).
- [ ] `default_transaction_read_only = on`, `statement_timeout <= 5s`, `lock_timeout <= 2s`.
- [ ] Sensitive tables (`api_keys`, `sessions`, `users` PII) excluded or fronted by masked views.
- [ ] Connected to a **local container** (for dev/migrations) or a **read replica** (for prod inspection)—never the live primary with write creds.
- [ ] MCP server version pinned and audited (never run unpinned third-party `npx -y` database MCP packages blindly against real credentials).

## Frequently asked questions

**What is a Postgres MCP server?**
A Postgres MCP (Model Context Protocol) server connects an AI assistant or coding agent like Claude Code or Cursor to a PostgreSQL database so the model can inspect schemas, run queries, and verify migrations through structured tool calls instead of copy-pasting SQL by hand.

**Is it safe to connect an AI agent directly to a production PostgreSQL database via MCP?**
Never connect an AI agent to production with write or superuser credentials. If you allow production inspection at all, connect to a read replica using a dedicated read-only role with `default_transaction_read_only = on`, a strict `statement_timeout` (such as 5 seconds), and Row-Level Security or column-level views that exclude secrets and PII.

**Should an MCP server expose raw SQL or scoped domain tools?**
For local developer debugging on isolated dev databases, a read-only SQL MCP server is very useful. For production SaaS or multi-tenant apps, expose narrow domain tools (like `create_draft_post` or `list_open_incidents`) backed by typed API permissions rather than arbitrary SQL.

**How do you stop a Postgres MCP query from locking up your database?**
Enforce role-level timeouts directly inside PostgreSQL: `ALTER ROLE mcp_readonly SET statement_timeout = '5s'` and `SET lock_timeout = '2s'`, cap returned rows in the MCP tool wrapper, and run against a read replica or local isolated copy.
