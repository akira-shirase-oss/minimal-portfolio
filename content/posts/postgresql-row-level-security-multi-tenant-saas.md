+++
title = "Row-Level Security (RLS) in PostgreSQL for multi-tenant SaaS"
description = "Enforce multi-tenant isolation in PostgreSQL with RLS, FORCE ROW LEVEL SECURITY, SET LOCAL, PgBouncer safety, Neon gotchas, and Rust attack tests."
date = 2026-11-23T11:15:00-05:00
updated = 2026-12-07

[taxonomies]
tags = ["postgres", "security", "databases", "architecture"]

[extra]
seo_title = "PostgreSQL Row-Level Security (RLS) Guide & Multi-Tenant SQL"
kind = "guide"
related = ["neon-postgres-migrations-without-superuser", "pgbouncer-and-postgresql-connection-pooling-guide", "proving-security-attack-tests-fail-with-mutation-harness"]

[[extra.faqs]]
q = "Does PostgreSQL Row-Level Security (RLS) work with connection pooling like PgBouncer?"
a = "Yes—as long as you set the tenant context using transaction-scoped SET LOCAL (or set_config(..., true)) inside every transaction. Never use session-level SET with a connection pooler, or one tenant's ID will leak to the next request sharing that connection."

[[extra.faqs]]
q = "Why is FORCE ROW LEVEL SECURITY needed in Postgres?"
a = "By default, the PostgreSQL role that owns a table bypasses RLS policies silently. Adding ALTER TABLE ... FORCE ROW LEVEL SECURITY ensures even the table owner is subject to the policy (though running production queries as a separate least-privilege non-owner role is still best practice)."

[[extra.faqs]]
q = "Does PostgreSQL RLS slow down multi-tenant queries?"
a = "Overhead is minimal when your policy compares an indexed tenant_id column against a simple current_setting('app.tenant_id', true)::uuid expression. Always create composite indexes starting with tenant_id (e.g., (tenant_id, id)) and inspect EXPLAIN ANALYZE to confirm index scans."

[[extra.faqs]]
q = "What is the difference between AS PERMISSIVE and AS RESTRICTIVE RLS policies in PostgreSQL?"
a = "Permissive policies (the default) are OR'd together—if any permissive policy allows a row, it is visible. Restrictive policies are AND'd with everything else, making AS RESTRICTIVE safer when layering tenant isolation alongside role-based access rules so a second policy can never accidentally widen tenant access."
+++

**Row-Level Security (RLS) moves multi-tenant isolation from "every developer remembers `WHERE tenant_id = $1`" to "PostgreSQL refuses to return or mutate another tenant's rows even if an application query forgets the filter."**

In a multi-tenant SaaS application, forgetting a single `WHERE tenant_id = $1` on one reporting query, GraphQL resolver, or background worker is an instant S1 data breach. In [Colophon CMS](@/colophon/_index.md), we pair type-level tenant scoping in Rust with PostgreSQL RLS so **both** layers have to fail simultaneously before a cross-tenant read or write can ever succeed.

Most RLS documentation stops right after `ENABLE ROW LEVEL SECURITY`, leaving four dangerous production holes open (table-owner bypass, PgBouncer session bleed, missing `WITH CHECK`, and Neon non-superuser refusals). Here is the complete, production-hardened PostgreSQL RLS setup—including exact SQL, Rust `sqlx` request scoping, index verification, and an automated cross-tenant attack test.

## The five rules of production PostgreSQL RLS

| Rule | Broken default / shortcut | Hardened production pattern |
|---|---|---|
| **1. Separate migrator & runtime roles** | App connects as `postgres` superuser or table owner | `app_migrator` owns tables (`CREATEROLE`); `app_runtime` has `NOSUPERUSER NOBYPASSRLS` + `SELECT/INSERT/UPDATE/DELETE` only |
| **2. Enable `FORCE ROW LEVEL SECURITY`** | Only `ENABLE ROW LEVEL SECURITY` | Add `FORCE ROW LEVEL SECURITY` so even table owners never silently bypass policies |
| **3. Transaction-scoped `SET LOCAL` only** | Session-level `SET app.tenant_id = ...` | `SELECT set_config('app.tenant_id', $1, true)` inside `BEGIN ... COMMIT` (safe with [PgBouncer](@/posts/pgbouncer-and-postgresql-connection-pooling-guide.md)!) |
| **4. Guard writes with `WITH CHECK`** | Policy defines `USING (...)` only | Define **both** `USING` (reads/updates/deletes) and `WITH CHECK` (blocks inserting rows with another tenant's ID) |
| **5. Fail closed when unset** | Throwing on missing setting or matching empty strings | `NULLIF(current_setting('app.tenant_id', true), '')::uuid` returns `NULL` → `tenant_id = NULL` evaluates false → `0` rows |

## Complete schema, role separation, and RLS policy SQL

```sql
-- 1. Least-privilege runtime role (NO superuser, NO BYPASSRLS)
CREATE ROLE app_runtime LOGIN PASSWORD 'replace-with-secret' NOSUPERUSER NOBYPASSRLS;

-- 2. Multi-tenant table with composite tenant-first index
CREATE TABLE documents (
    id          uuid        PRIMARY KEY,
    tenant_id   uuid        NOT NULL,
    title       text        NOT NULL,
    body        jsonb       NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);

-- Putting tenant_id FIRST lets PostgreSQL use fast index scans under RLS
CREATE INDEX idx_documents_tenant_created
    ON documents (tenant_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE documents TO app_runtime;

-- 3. Enable AND force RLS
ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE documents FORCE ROW LEVEL SECURITY;

-- 4. Policy fails closed if app.tenant_id is unset or empty
CREATE POLICY tenant_isolation ON documents
    AS RESTRICTIVE
    FOR ALL
    TO app_runtime
    USING (
        tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    )
    WITH CHECK (
        tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    );

-- Note: RESTRICTIVE policies require at least one PERMISSIVE policy to grant access!
CREATE POLICY app_runtime_access ON documents
    AS PERMISSIVE
    FOR ALL
    TO app_runtime
    USING (true)
    WITH CHECK (true);
```

Notice that critical PostgreSQL detail: **`AS RESTRICTIVE` policies are AND'd with `AS PERMISSIVE` policies**, and if a table has *only* a restrictive policy with zero permissive policies, PostgreSQL denies **all** rows! Pairing a base permissive policy with `AS RESTRICTIVE` tenant isolation guarantees that any future role policy added to `documents` can never accidentally bypass `tenant_id` isolation.

## Request-scoped tenant context in Rust (`sqlx` + PgBouncer safe)

Wrap every authenticated database operation in a tiny helper that opens a transaction and executes transaction-local `set_config(..., true)`. Never pass raw `&PgPool` into tenant-scoped handlers—require `&mut Transaction<'_, Postgres>` (see [passing `sqlx::Transaction` across service layers](@/posts/passing-sqlx-transaction-across-rust-service-layers.md)):

```rust
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

pub async fn begin_tenant_tx(
    pool: &PgPool,
    tenant_id: Uuid,
) -> Result<Transaction<'_, Postgres>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    // Third argument `true` == SET LOCAL: cleared automatically at COMMIT or ROLLBACK
    sqlx::query("SELECT set_config('app.tenant_id', $1, true)")
        .bind(tenant_id.to_string())
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}
```

Why `set_config(..., true)` matters under connection pooling: if a handler returns early with `?` or panics, `tx` drops, Postgres rolls back, and `app.tenant_id` disappears completely before the underlying socket returns to `PgPool` or PgBouncer.

## Three sneaky RLS pitfalls (Neon, views, and indexes)

### 1. The Neon Postgres custom `SET` refusal
If you host on Neon (where no superuser exists), **never** attach `SET app.tenant_id = ''` onto a `CREATE FUNCTION ... SET` or `ALTER DATABASE ... SET` statement—Neon refuses custom parameter `SET` clauses for non-superusers and refuses `GRANT SET ON PARAMETER`. Instead, save, clear, and restore custom settings *inside* the function body using `set_config`. (Full breakdown in [Migrating to Neon Postgres without superuser](@/posts/neon-postgres-migrations-without-superuser.md).)

### 2. Views silently bypass RLS unless marked `security_invoker = true`!
Prior to PostgreSQL 15, views always executed with the permissions of the **view owner** (usually your migrator/admin role!), quietly bypassing RLS policies when queried by `app_runtime`. On PostgreSQL 15+, always create views on tenant tables with **`WITH (security_invoker = true)`**:

```sql
CREATE VIEW active_documents
WITH (security_invoker = true) AS
SELECT id, tenant_id, title, created_at
FROM documents;
```

### 3. Verify RLS stays index-backed (`EXPLAIN (ANALYZE, BUFFERS)`)
If your policy wraps `tenant_id` in a function or queries a subquery without an index, PostgreSQL degrades to slow sequential scans as tables grow. Always place `tenant_id` as the **leading column** of composite B-tree indexes (`(tenant_id, id)`, `(tenant_id, created_at DESC)`) and verify `Index Scan` with `EXPLAIN (ANALYZE, BUFFERS)` while connected as `app_runtime` ([PostgreSQL indexing & `EXPLAIN ANALYZE` guide](@/posts/postgresql-indexing-explain-analyze-and-vacuum-guide.md)).

## Automated cross-tenant attack test (prove RLS actually blocks leaks)

Never assume RLS works because `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` ran in a migration. Write an automated integration test connecting **as the actual `app_runtime` role** (never the superuser!) that attacks every path:

```rust
#[tokio::test]
async fn rls_blocks_unset_and_cross_tenant_reads_and_writes() {
    let runtime_pool = connect_as_app_runtime().await;
    let (tenant_a, tenant_b, doc_b_id) = seed_two_tenants_as_migrator().await;

    // 1. Unset tenant context MUST fail closed with 0 rows
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM documents")
        .fetch_one(&runtime_pool)
        .await
        .unwrap();
    assert_eq!(count, 0, "unset app.tenant_id leaked rows!");

    // 2. Scoped to Tenant A, reading Tenant B's exact UUID MUST return None
    let mut tx = begin_tenant_tx(&runtime_pool, tenant_a).await.unwrap();
    let leaked: Option<Uuid> = sqlx::query_scalar("SELECT id FROM documents WHERE id = $1")
        .bind(doc_b_id)
        .fetch_optional(&mut *tx)
        .await
        .unwrap();
    assert!(leaked.is_none(), "Tenant A read Tenant B's document!");

    // 3. Scoped to Tenant A, inserting a row claiming tenant_b MUST fail with SQLSTATE 42501
    let err = sqlx::query("INSERT INTO documents (id, tenant_id, title, body) VALUES ($1, $2, 'x', '{}')")
        .bind(Uuid::new_v4())
        .bind(tenant_b)
        .execute(&mut *tx)
        .await
        .expect_err("Tenant A inserted a row owned by Tenant B!");
    assert_eq!(err.as_database_error().unwrap().code().as_deref(), Some("42501"));
}
```

Pair this test with a [mutation proof harness](@/posts/proving-security-attack-tests-fail-with-mutation-harness.md) that temporarily disables RLS or grants `BYPASSRLS` on a scratch copy and verifies the test goes red—confirming your attack test is genuinely exercising PostgreSQL's policy engine.

## PostgreSQL RLS command & inspection reference (`USING` vs. `WITH CHECK`)

When auditing or debugging **PostgreSQL row-level security** policies against official behavior, keep this exact command matrix handy—forgetting how `UPDATE` evaluates *both* clauses is a frequent source of confusing `42501` permission errors:

| SQL command | `USING` expression checked? | `WITH CHECK` expression checked? | Practical effect |
|---|---|---|---|
| **`SELECT`** | Yes | No | Filters visible rows silently (hidden rows look like `0` rows, not an error) |
| **`INSERT`** | No | **Yes** | Rejects rows that fail `WITH CHECK` with `SQLSTATE 42501` (`new row violates row-level security policy`) |
| **`UPDATE`** | **Yes** (existing row) | **Yes** (new row; defaults to `USING` if omitted) | Prevents both updating another tenant's row *and* reassigning `tenant_id` to another tenant |
| **`DELETE`** | **Yes** | No | Can only delete rows matching `USING`; other tenants' rows are ignored (`DELETE 0`) |
| **`ALL`** | **Yes** | **Yes** | Applies to every command above |

Run these two inspection queries in `psql` or CI after migrations to verify no multi-tenant table accidentally shipped without `FORCE ROW LEVEL SECURITY` or policies:

```sql
-- 1. Confirm both relrowsecurity (ENABLE) and relforcerowsecurity (FORCE) are true
SELECT relname AS table_name,
       relrowsecurity AS rls_enabled,
       relforcerowsecurity AS rls_forced
FROM pg_class
WHERE relnamespace = 'public'::regnamespace
  AND relkind = 'r'
ORDER BY relname;

-- 2. Inspect every active policy, its permissive/restrictive mode, roles, and predicates
SELECT tablename, policyname, permissive, roles, cmd, qual AS using_expr, with_check
FROM pg_policies
WHERE schemaname = 'public'
ORDER BY tablename, policyname;
```

## Frequently asked questions

**Does PostgreSQL Row-Level Security (RLS) work with connection pooling like PgBouncer?**
Yes—as long as you set the tenant context using transaction-scoped `SET LOCAL` (or `set_config(..., true)`) inside every transaction. Never use session-level `SET` with a connection pooler, or one tenant's ID will leak to the next request sharing that connection.

**Why is `FORCE ROW LEVEL SECURITY` needed in Postgres?**
By default, the PostgreSQL role that owns a table bypasses RLS policies silently. Adding `ALTER TABLE ... FORCE ROW LEVEL SECURITY` ensures even the table owner is subject to the policy (though running production queries as a separate least-privilege non-owner role is still best practice).

**Does PostgreSQL RLS slow down multi-tenant queries?**
Overhead is minimal when your policy compares an indexed `tenant_id` column against a simple `current_setting('app.tenant_id', true)::uuid` expression. Always create composite indexes starting with `tenant_id` (e.g., `(tenant_id, id)`) and inspect `EXPLAIN ANALYZE` to confirm index scans.

**What is the difference between `AS PERMISSIVE` and `AS RESTRICTIVE` RLS policies in PostgreSQL?**
Permissive policies (the default) are OR'd together—if any permissive policy allows a row, it is visible. Restrictive policies are AND'd with everything else, making `AS RESTRICTIVE` safer when layering tenant isolation alongside role-based access rules so a second policy can never accidentally widen tenant access.
