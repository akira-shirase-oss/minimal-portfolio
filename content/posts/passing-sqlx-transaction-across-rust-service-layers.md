+++
title = "Passing sqlx::Transaction across Rust service layers without fighting Acquire lifetimes"
description = "How to fix 'implementation of sqlx::Acquire is not general enough' in Rust: passing &mut PgConnection cleanly across repositories, transactions, and pools."
date = 2026-12-05T12:10:00-05:00

[taxonomies]
tags = ["rust", "postgres", "architecture", "reliability"]

[extra]
kind = "guide"
seo_title = "Passing sqlx::Transaction in Rust: Fix Acquire Lifetimes"
related = ["axum-intoresponse-error-handling-mapping-sqlx-postgres-errors", "rust-axum-tokio-sqlx-production-guide", "sqlx-offline-mode-in-docker-and-ci-without-database-url"]

[[extra.faqs]]
q = "Why does generic sqlx::Acquire fail with 'implementation of Acquire is not general enough'?"
a = "Writing generic async functions over impl Acquire<'c, Database = Postgres> or impl Executor<'e, Database = Postgres> often collides with Rust's higher-ranked trait bounds (HRTB) when called multiple times or across async fn boundaries. Taking a concrete &mut PgConnection in repository functions avoids generics completely."

[[extra.faqs]]
q = "How do you pass a sqlx::Transaction to a helper function that expects &mut PgConnection?"
a = "Dereference the transaction as &mut *tx. In sqlx 0.7 and 0.8, Transaction<'_, Postgres> implements DerefMut<Target = PgConnection>, so any repository function accepting &mut PgConnection works seamlessly with an active transaction."

[[extra.faqs]]
q = "Can a single repository function work with both a PgPool and a Transaction?"
a = "Yes—either take &mut PgConnection (and pass &mut *pool.acquire().await? for non-transactional reads, or &mut *tx inside a transaction), or use sqlx::PgExecutor<'e> only for single-query leaf functions."

[[extra.faqs]]
q = "What happens in sqlx if a Transaction is dropped without calling commit()?"
a = "sqlx automatically rolls back an uncommitted Transaction when it is dropped (sending ROLLBACK on the connection or returning it to be reset by the pool). That makes early ? returns inside a multi-step service method fail closed by default."
+++

Every Rust developer using `sqlx` tries to build a clean repository layer—and runs headfirst into one of the most notorious compiler errors in the Rust ecosystem:

```text
error: implementation of `sqlx::Acquire` is not general enough
  = note: `sqlx::Acquire<'0>` would have to be implemented for the type `&mut sqlx::Transaction<'_, Postgres>`
  = note: ...but `sqlx::Acquire<'1>` is actually implemented for the type `&'1 mut sqlx::Transaction<'_, Postgres>`
```

You spend two hours adding `'a`, `'b`, `for<'c>`, and `where` clauses until your function signature is longer than the SQL query itself.

**Stop making your repository functions generic over `Acquire` or `Executor`.** There is a one-line concrete type that works with transactions, pooled connections, and RLS `SET LOCAL` scoping—with **zero** generic lifetimes.

## The fix: take `&mut PgConnection` in repository functions

In `sqlx` (0.7 and 0.8), `sqlx::Transaction<'_, Postgres>` implements `DerefMut<Target = PgConnection>`, and a `PoolConnection<Postgres>` from `pool.acquire().await?` also derefs to `&mut PgConnection`.

Write every repository function against the concrete **`&mut PgConnection`**:

```rust
use sqlx::PgConnection;
use uuid::Uuid;

pub async fn insert_order(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    amount_cents: i64,
) -> Result<Uuid, sqlx::Error> {
    let row = sqlx::query!(
        "INSERT INTO orders (id, tenant_id, amount_cents) VALUES ($1, $2, $3) RETURNING id",
        Uuid::new_v4(),
        tenant_id,
        amount_cents,
    )
    .fetch_one(conn)
    .await?;

    Ok(row.id)
}

pub async fn enqueue_outbox(
    conn: &mut PgConnection,
    order_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query!(
        "INSERT INTO outbox_jobs (id, topic, payload) VALUES ($1, 'order.created', $2)",
        Uuid::new_v4(),
        serde_json::json!({ "order_id": order_id }),
    )
    .execute(conn)
    .await?;

    Ok(())
}
```

### Calling multiple repositories inside one atomic transaction

Now your service layer owns the `PgPool`, starts the transaction, sets any [Row-Level Security](@/posts/postgresql-row-level-security-multi-tenant-saas.md) `SET LOCAL` tenant context, and passes **`&mut *tx`** down to every repository call:

```rust
use sqlx::PgPool;
use uuid::Uuid;

pub async fn place_order(
    pool: &PgPool,
    tenant_id: Uuid,
    amount_cents: i64,
) -> Result<Uuid, AppError> {
    let mut tx = pool.begin().await?;

    // Tenant-scoped RLS context (resets automatically on COMMIT or drop/ROLLBACK)
    sqlx::query("SELECT set_config('app.tenant_id', $1, true)")
        .bind(tenant_id.to_string())
        .execute(&mut *tx)
        .await?;

    let order_id = insert_order(&mut *tx, tenant_id, amount_cents).await?;
    enqueue_outbox(&mut *tx, order_id).await?;

    tx.commit().await?;
    Ok(order_id)
}
```

Look at what that buys you:
- **Zero lifetime parameters.** Zero `Acquire` / `Executor` trait-bound gymnastics.
- **Automatic rollback on `?`:** if `enqueue_outbox` fails, `tx` drops without `commit()` and rolls back `insert_order` automatically.
- **Multiple queries on the same connection:** unlike `impl PgExecutor<'_>` (which consumes the executor on the first query because `&mut PgConnection` is non-`Copy`), taking `&mut PgConnection` lets you reborrow `conn` (or `&mut *conn`) across as many sequential queries as you want inside one helper!

### Calling the exact same repository function without a transaction

If a read-only handler doesn't need a multi-statement transaction, grab a connection from the pool once and pass `&mut *conn`:

```rust
pub async fn get_order_handler(
    State(pool): State<PgPool>,
    Path(order_id): Path<Uuid>,
) -> Result<Json<Order>, AppError> {
    let mut conn = pool.acquire().await?;
    let order = fetch_order(&mut *conn, order_id).await?;
    Ok(Json(order))
}
```

## Comparing the three `sqlx` function signatures

| Signature | Multiple queries per fn? | Works with `Transaction`? | Lifetime headaches? | Best for |
|---|---|---|---|---|
| **`conn: &mut PgConnection`** *(recommended)* | **Yes** | **Yes** (`&mut *tx`) | **None** | All repository functions & multi-step DB helpers |
| **`exec: impl PgExecutor<'e>`** | **No** (consumed after 1 query) | Yes (`&mut *tx`) and `&pool` | Low for single-query leaf | Tiny 1-query standalone helpers |
| **`tx: &mut Transaction<'_, Postgres>`** | Yes | Only inside a `Transaction` | None | Functions that *must* be guaranteed to run inside an open transaction (e.g., `FOR UPDATE` locks or `SET LOCAL`) |
| **`conn: impl Acquire<'c, Database = Postgres>`** | Yes | Yes | **High (HRTB errors)** | Almost never worth the complexity in app code |

## One subtle rule: use `&mut Transaction<'_, Postgres>` when a transaction is a *correctness requirement*

Across [Payment Sandbox](@/payment-sandbox/_index.md) and [Colophon CMS](@/colophon/_index.md), there is one place where we deliberately take `&mut Transaction<'_, Postgres>` instead of `&mut PgConnection`: **when calling the function outside a transaction would silently break correctness.**

Examples:
- Calling `SELECT ... FOR UPDATE` (outside a transaction, row locks release immediately before the next statement!).
- Calling `pg_advisory_xact_lock(...)` or `set_config(..., true)` (outside a transaction, transaction-scoped settings vanish immediately).

Taking `&mut Transaction<'_, Postgres>` makes it a **compile-time error** for any caller to forget `pool.begin().await?`. And remember: keep every transaction strictly local to Postgres—never hold `&mut Transaction` across an outbound HTTP call (see [Rust Axum + Tokio + SQLx concurrency traps](@/posts/rust-axum-tokio-sqlx-production-guide.md) and [Axum `IntoResponse` error handling](@/posts/axum-intoresponse-error-handling-mapping-sqlx-postgres-errors.md)).

## Frequently asked questions

**Why does generic `sqlx::Acquire` fail with `implementation of sqlx::Acquire is not general enough`?**
Writing generic async functions over `impl Acquire<'c, Database = Postgres>` or `impl Executor<'e, Database = Postgres>` often collides with Rust's higher-ranked trait bounds (HRTB) when called multiple times or across `async fn` boundaries. Taking a concrete `&mut PgConnection` in repository functions avoids generics completely.

**How do you pass a `sqlx::Transaction` to a helper function that expects `&mut PgConnection`?**
Dereference the transaction as `&mut *tx`. In `sqlx` 0.7 and 0.8, `Transaction<'_, Postgres>` implements `DerefMut<Target = PgConnection>`, so any repository function accepting `&mut PgConnection` works seamlessly with an active transaction.

**Can a single repository function work with both a `PgPool` and a `Transaction`?**
Yes—either take `&mut PgConnection` (and pass `&mut *pool.acquire().await?` for non-transactional reads, or `&mut *tx` inside a transaction), or use `sqlx::PgExecutor<'e>` only for single-query leaf functions.

**What happens in `sqlx` if a `Transaction` is dropped without calling `commit()`?**
`sqlx` automatically rolls back an uncommitted `Transaction` when it is dropped (sending `ROLLBACK` on the connection or returning it to be reset by the pool). That makes early `?` returns inside a multi-step service method fail closed by default.
