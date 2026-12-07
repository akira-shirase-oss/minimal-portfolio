+++
title = "Fixing SQLx 0.9 error[E0277]: dynamic SQL strings should be audited (SqlSafeStr & QueryBuilder)"
description = "Fix SQLx 0.9 E0277 SqlSafeStr errors: migrate format!() queries to QueryBuilder, PostgreSQL ANY($1) lists, allowlisted ORDER BY, and CI AssertSqlSafe."
date = 2026-12-07T10:30:00-05:00
updated = 2026-12-07

[taxonomies]
tags = ["rust", "postgres", "security", "reliability"]

[extra]
seo_title = "Fix SQLx 0.9 E0277: SqlSafeStr & QueryBuilder Migration"
kind = "guide"
related = ["rust-axum-tokio-sqlx-production-guide", "sqlx-offline-mode-in-docker-and-ci-without-database-url", "passing-sqlx-transaction-across-rust-service-layers"]

[[extra.faqs]]
q = "Why did SQLx 0.9 break dynamic SQL strings that compiled in SQLx 0.8?"
a = "SQLx 0.9 changed query(), query_as(), query_scalar(), and raw_sql() to accept impl SqlSafeStr instead of any &str. Only &'static str implements SqlSafeStr by default, so passing a runtime String or format!() result fails at compile time with E0277 to stop accidental SQL injection."

[[extra.faqs]]
q = "When should I use sqlx::QueryBuilder vs sqlx::AssertSqlSafe in SQLx 0.9?"
a = "Use sqlx::QueryBuilder (with push_bind) for every dynamic WHERE filter, multi-row INSERT, or conditional clause that involves runtime values. Reserve sqlx::AssertSqlSafe strictly for rare cases where an identifier or clause shape is dynamically constructed from a compile-time allowlist or enum—never for raw user input."

[[extra.faqs]]
q = "Can I pass a dynamic Vec of IDs without QueryBuilder or AssertSqlSafe in PostgreSQL?"
a = "Yes. In PostgreSQL, bind a Rust slice (&[Uuid] or &[i64]) directly to WHERE id = ANY($1) using a static &'static str literal. That keeps one prepared statement plan, avoids building N placeholders, and compiles cleanly in SQLx 0.9 with zero dynamic SQL."

[[extra.faqs]]
q = "How do I prevent developers or AI coding agents from abusing AssertSqlSafe?"
a = "Treat sqlx::AssertSqlSafe like unsafe in Rust: add a CI grep check that fails the build on any new AssertSqlSafe call lacking an explicit // SAFETY: comment, and require a negative SQL-injection test alongside every dynamic query path."
+++

Upgrading a Rust backend to **SQLx 0.9** often turns a previously clean `cargo check` into a wall of identical compiler errors anywhere your codebase passes a runtime `String` or `format!()` result into `sqlx::query`, `sqlx::query_as`, `sqlx::query_scalar`, or `sqlx::raw_sql`:

```text
error[E0277]: dynamic SQL strings should be audited for possible injections
   = help: the trait `SqlSafeStr` is not implemented for `&std::string::String`
   = note: prefer literal SQL strings with bind parameters or `QueryBuilder` to add dynamic data to a query.
```

This is not a bug in your Rust toolchain or a broken lifetime. SQLx 0.9 intentionally narrowed query entry points from `&str` to **`impl SqlSafeStr`**, which is implemented by default **only for `&'static str`** string literals. The goal is to turn accidental SQL injection via `format!()` into a compile-time error instead of a production incident.

Here is the exact migration map for every real pattern that triggers `E0277`—from dynamic `WHERE` filters and `IN (...)` lists to dynamic `ORDER BY` sorting and schema-qualified queries—plus how to guard `sqlx::AssertSqlSafe` in CI.

## Quick fix matrix: which replacement to choose

| Pattern that broke in SQLx 0.9 | Safest fix | Needs `AssertSqlSafe`? |
|---|---|---|
| `format!("SELECT ... WHERE id IN ({})", ids)` | PostgreSQL **`= ANY($1)`** with a static `&'static str` + `&[T]` slice | **No** |
| Optional search / filter `WHERE` clauses | **`sqlx::QueryBuilder`** with `.push()` + `.push_bind()` | **No** |
| Bulk multi-row `INSERT` with variable batch size | **`QueryBuilder::push_values()`** (or Postgres `UNNEST($1::..., $2::...)`) | **No** |
| Dynamic `ORDER BY` column / direction from API query params | **`match` to `&'static str` constants** + `QueryBuilder::push()` | **No** |
| Dynamic table/schema name from internal allowlist or test harness | Allowlist enum + **`sqlx::AssertSqlSafe(sql)`** with `// SAFETY:` audit | **Only here** |

The rule is simple: **95% of codebases upgrading to SQLx 0.9 do not need `AssertSqlSafe` at all.** If you find yourself wrapping `format!()` in `AssertSqlSafe` just to silence `E0277` quickly, you are throwing away the exact security guarantee SQLx 0.9 added.

## 1. Dynamic `WHERE` filters: migrate `format!()` to `QueryBuilder`

The most common `E0277` culprit is an endpoint with optional filters (tenant, status, search query, pagination cursor) where someone concatenated SQL strings into a `String`.

### Before (fails to compile in SQLx 0.9)

```rust
// Fails in SQLx 0.9 with:
// error[E0277]: dynamic SQL strings should be audited for possible injections
let mut sql = String::from("SELECT id, slug, title FROM posts WHERE site_id = $1");
if status.is_some() {
    sql.push_str(" AND status = $2");
}
let rows = sqlx::query_as::<_, PostRow>(&sql)
    .bind(site_id)
    .fetch_all(&pool)
    .await?;
```

### After (compiles cleanly, parameter-safe, zero placeholder math)

`sqlx::QueryBuilder` tracks PostgreSQL `$1, $2, ...` parameter numbering automatically and accepts only static SQL fragments in `.push()` while binding runtime values through `.push_bind()`:

```rust
use sqlx::{FromRow, PgPool, Postgres, QueryBuilder};
use uuid::Uuid;

#[derive(Debug, FromRow)]
pub struct PostRow {
    pub id: Uuid,
    pub slug: String,
    pub title: String,
}

pub struct PostFilter<'a> {
    pub site_id: Uuid,
    pub status: Option<&'a str>,
    pub search: Option<&'a str>,
    pub limit: i64,
}

pub async fn list_posts(
    pool: &PgPool,
    filter: PostFilter<'_>,
) -> Result<Vec<PostRow>, sqlx::Error> {
    let mut qb: QueryBuilder<Postgres> = QueryBuilder::new(
        "SELECT id, slug, title FROM posts WHERE site_id = ",
    );
    qb.push_bind(filter.site_id);

    if let Some(status) = filter.status {
        qb.push(" AND status = ");
        qb.push_bind(status);
    }

    if let Some(term) = filter.search {
        qb.push(" AND title ILIKE ");
        qb.push_bind(format!("%{term}%"));
    }

    qb.push(" ORDER BY created_at DESC LIMIT ");
    qb.push_bind(filter.limit.clamp(1, 100));

    qb.build_query_as::<PostRow>()
        .fetch_all(pool)
        .await
}
```

Notice two subtle wins beyond fixing `E0277`:
- You never miscount `$3` vs `$4` when an optional filter is `None`.
- Calling `filter.limit.clamp(1, 100)` guarantees a caller cannot ask for `LIMIT 1000000` even though `limit` is safely bound.

If you are passing an active database transaction into helpers like `list_posts`, accept `&mut PgConnection` rather than `&PgPool` so the exact same function works inside transactions and read paths (see [passing `sqlx::Transaction` across Rust service layers](@/posts/passing-sqlx-transaction-across-rust-service-layers.md)).

## 2. Dynamic `IN (...)` lists: stop building placeholders, use `= ANY($1)`

Another frequent trigger for `E0277` is building `WHERE id IN ($1, $2, $3)` dynamically from a `Vec<Uuid>`.

In PostgreSQL, **do not build dynamic `IN` strings at all**. Bind the Rust slice directly to **`= ANY($1)`** with a plain `&'static str`:

```rust
use sqlx::PgPool;
use uuid::Uuid;

pub async fn fetch_posts_by_ids(
    pool: &PgPool,
    site_id: Uuid,
    ids: &[Uuid],
) -> Result<Vec<(Uuid, String)>, sqlx::Error> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }

    sqlx::query_as::<_, (Uuid, String)>(
        "SELECT id, title
         FROM posts
         WHERE site_id = $1
           AND id = ANY($2)",
    )
    .bind(site_id)
    .bind(ids)
    .fetch_all(pool)
    .await
}
```

Why `= ANY($2)` beats a dynamic `IN (...)` list even before SQLx 0.9:
- **Zero dynamic SQL:** Compiles with static `sqlx::query_as` and even compile-time checked `sqlx::query_as!` in [SQLx offline mode](@/posts/sqlx-offline-mode-in-docker-and-ci-without-database-url.md).
- **One prepared statement cache entry:** `IN ($1, $2)` and `IN ($1, $2, $3)` create separate prepared plans per list length; `= ANY($2)` reuses one plan regardless of slice length.

## 3. Dynamic `ORDER BY` without `AssertSqlSafe`

Bind parameters cannot represent SQL identifiers or sort keywords (`ASC`/`DESC`), which tempts developers into writing `format!("... ORDER BY {col} {dir}")`. That fails in SQLx 0.9—and if `col` comes from an HTTP query string, it is a classic SQL injection hole.

Map user input onto a strict Rust enum whose method returns a **`&'static str`** literal, then push that literal into `QueryBuilder`:

```rust
use sqlx::{Postgres, QueryBuilder};

#[derive(Debug, Clone, Copy)]
pub enum PostSort {
    NewestFirst,
    OldestFirst,
    TitleAsc,
}

impl PostSort {
    pub fn from_query(raw: Option<&str>) -> Result<Self, &'static str> {
        match raw.unwrap_or("newest") {
            "newest" => Ok(Self::NewestFirst),
            "oldest" => Ok(Self::OldestFirst),
            "title" => Ok(Self::TitleAsc),
            _ => Err("unsupported sort parameter"),
        }
    }

    const fn order_by_clause(self) -> &'static str {
        match self {
            Self::NewestFirst => " ORDER BY created_at DESC, id DESC",
            Self::OldestFirst => " ORDER BY created_at ASC, id ASC",
            Self::TitleAsc => " ORDER BY title ASC, id ASC",
        }
    }
}

pub fn apply_sort(qb: &mut QueryBuilder<'_, Postgres>, sort: PostSort) {
    // &'static str satisfies SqlSafeStr — zero AssertSqlSafe needed.
    qb.push(sort.order_by_clause());
}
```

Because `order_by_clause()` returns a `&'static str`, the compiler enforces that no untrusted bytes can ever reach the `ORDER BY` clause, and invalid query values return a clean HTTP `400`/`422` at your Axum boundary (see [Axum `IntoResponse` error handling & Postgres SQLSTATE map](@/posts/axum-intoresponse-error-handling-mapping-sqlx-postgres-errors.md)).

## 4. When `sqlx::AssertSqlSafe` is actually appropriate (and how to audit it)

There are two legitimate cases where the SQL text truly cannot be a compile-time literal:
1. **Isolated test harness setup / teardown** (for example, creating or dropping an ephemeral schema/database named after a freshly generated UUID in integration tests, like the isolated test runners we use for [Colophon CMS](@/colophon/_index.md) and [Payment Sandbox](@/payment-sandbox/_index.md)).
2. **Internal partitioned tables or schema routing** where the table name is derived from a validated allowlist or strict ASCII identifier format, never from raw client input.

In those rare spots, validate the identifier strictly *before* formatting and wrap the owned `String` in **`sqlx::AssertSqlSafe`**:

```rust
use sqlx::PgConnection;

/// Creates an isolated test schema. Rejects anything outside `[a-z0-9_]`.
pub async fn create_ephemeral_schema(
    conn: &mut PgConnection,
    schema_name: &str,
) -> Result<(), String> {
    let valid = !schema_name.is_empty()
        && schema_name.len() <= 48
        && schema_name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');

    if !valid {
        return Err("invalid schema identifier".to_string());
    }

    let ddl = format!(r#"CREATE SCHEMA IF NOT EXISTS "{schema_name}""#);

    // SAFETY: `schema_name` is strictly validated to `[a-z0-9_]{1,48}` above
    // and never sourced from external user input.
    sqlx::query(sqlx::AssertSqlSafe(ddl))
        .execute(conn)
        .await
        .map_err(|e| e.to_string())?;

    Ok(())
}
```

### Add a CI gate so `AssertSqlSafe` cannot silently creep into handlers

One reason SQLx 0.9's design works so well is that `AssertSqlSafe` is **greppable**—just like `unsafe` in Rust. Add a 6-line check to CI so neither a rushed engineer nor an AI coding agent can bypass `E0277` inside HTTP handlers without review:

```bash
#!/usr/bin/env bash
# scripts/check-sql-safe.sh — fail CI if AssertSqlSafe appears inside API handlers
set -euo pipefail

# 1. Forbid AssertSqlSafe anywhere in HTTP handler / route modules
if grep -rn "AssertSqlSafe" crates/*/src/routes crates/*/src/handlers 2>/dev/null; then
  echo "FAIL: AssertSqlSafe is forbidden inside HTTP handler modules. Use QueryBuilder or = ANY(\$1)." >&2
  exit 1
fi

# 2. Require a // SAFETY: comment directly above any allowed AssertSqlSafe call
hits="$(grep -rn -B1 "AssertSqlSafe" crates/ 2>/dev/null | grep -v "SAFETY:" | grep "AssertSqlSafe" || true)"
if [ -n "$hits" ]; then
  echo "FAIL: AssertSqlSafe call missing preceding '// SAFETY:' comment:" >&2
  echo "$hits" >&2
  exit 1
fi

echo "PASS: SQLx SqlSafeStr audit clean."
```

Combine that gate with your standard `cargo sqlx prepare --workspace --check` step and negative injection tests (passing `' OR '1'='1` into every search and sort parameter and asserting `400` or zero leaked rows; see [proving security attack tests fail](@/posts/proving-security-attack-tests-fail-with-mutation-harness.md)).

## Frequently asked questions

**Why did SQLx 0.9 break dynamic SQL strings that compiled in SQLx 0.8?**
SQLx 0.9 changed `query()`, `query_as()`, `query_scalar()`, and `raw_sql()` to accept `impl SqlSafeStr` instead of any `&str`. Only `&'static str` implements `SqlSafeStr` by default, so passing a runtime `String` or `format!()` result fails at compile time with `E0277` to stop accidental SQL injection.

**When should I use `sqlx::QueryBuilder` vs `sqlx::AssertSqlSafe` in SQLx 0.9?**
Use `sqlx::QueryBuilder` (with `push_bind`) for every dynamic `WHERE` filter, multi-row `INSERT`, or conditional clause that involves runtime values. Reserve `sqlx::AssertSqlSafe` strictly for rare cases where an identifier or clause shape is dynamically constructed from a compile-time allowlist or enum—never for raw user input.

**Can I pass a dynamic `Vec` of IDs without `QueryBuilder` or `AssertSqlSafe` in PostgreSQL?**
Yes. In PostgreSQL, bind a Rust slice (`&[Uuid]` or `&[i64]`) directly to `WHERE id = ANY($1)` using a static `&'static str` literal. That keeps one prepared statement plan, avoids building `N` placeholders, and compiles cleanly in SQLx 0.9 with zero dynamic SQL.

**How do I prevent developers or AI coding agents from abusing `AssertSqlSafe`?**
Treat `sqlx::AssertSqlSafe` like `unsafe` in Rust: add a CI grep check that fails the build on any new `AssertSqlSafe` call lacking an explicit `// SAFETY:` comment, and require a negative SQL-injection test alongside every dynamic query path.
