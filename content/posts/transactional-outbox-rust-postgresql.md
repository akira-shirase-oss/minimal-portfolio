+++
title = "Transactional outbox in Rust + PostgreSQL: schema, worker loop, and kill -9 drills"
description = "Eliminate dual-write bugs in Rust + PostgreSQL with the transactional outbox pattern: lease schema, SKIP LOCKED worker loop, pruning, and kill -9 drills."
date = 2026-11-23T10:15:00-05:00
updated = 2026-12-07

[taxonomies]
tags = ["rust", "postgres", "reliability", "architecture"]

[extra]
seo_title = "Transactional Outbox Pattern in PostgreSQL & Rust (Guide)"
kind = "guide"
related = ["stripe-idempotency-keys-and-retry-safety", "postgresql-vs-redis-for-background-job-queues", "sqlx-pglistener-silently-drops-notifications"]

[[extra.faqs]]
q = "What problem does the transactional outbox pattern solve?"
a = "It eliminates dual-write bugs between your database and external side effects (webhooks, emails, message brokers). Because the domain state change and the outbox event row commit inside the exact same PostgreSQL transaction, an event is never published for a rolled-back write and never silently lost if the server crashes right after COMMIT."

[[extra.faqs]]
q = "Does an outbox guarantee exactly-once delivery?"
a = "It guarantees at-least-once delivery. If the worker delivers the HTTP request and crashes before writing delivered_at, the row will be retried after the lease expires. Pair the outbox with an idempotency key on the receiver to get end-to-end exactly-once effect."

[[extra.faqs]]
q = "How do we keep the outbox table from bloating?"
a = "Delete delivered rows once delivered_at < now() - interval '7 days' in bounded batches (LIMIT 1000) or archive them, use a partial index WHERE delivered_at IS NULL so active claims stay tiny, and lower autovacuum_vacuum_scale_factor on the outbox table."

[[extra.faqs]]
q = "Why use locked_until instead of a boolean in_progress column in an outbox table?"
a = "If a worker dies from kill -9 or an OOM kill while delivering an event, a boolean in_progress = true stays stuck forever. A timestamp lease (locked_until = now() + interval '30 seconds') expires automatically so another worker reclaims and finishes the delivery."
+++

**Never make an outbound HTTP call or push to a message broker inside a PostgreSQL transaction—and never fire it right after `COMMIT` without a durable record.**

Both naive shortcuts break in production:
- **Calling HTTP *inside* the transaction:** holds a `sqlx` connection open while a slow third-party webhook hangs for 15 seconds (starving your entire pool!)—and if Postgres later rolls back, the external system already acted on an event that never happened.
- **Calling HTTP *after* `COMMIT`:** if your server restarts, OOMs, or drops the network 2 milliseconds after `COMMIT`, the webhook or email is lost forever with zero trace.

The fix is the **transactional outbox pattern**: insert your domain row *and* an `outbox_events` row inside the **exact same PostgreSQL transaction**, commit in milliseconds, and let a separate worker deliver pending rows at least once. We use this pattern across [Colophon CMS](@/colophon/_index.md) and [Payment Sandbox](@/payment-sandbox/_index.md) (and pair it with a framed file journal in [Durable Runner](@/durable-runner/_index.md)).

Here is the complete PostgreSQL schema, the Rust + `sqlx` worker loop, table-bloat tuning, and the `kill -9` drill that proves it survives real crashes.

## Step 1: Lease-based outbox schema (with partial index & autovacuum tuning)

```sql
CREATE TABLE outbox_events (
    id              uuid        PRIMARY KEY,
    tenant_id       uuid        NOT NULL,
    topic           text        NOT NULL,
    payload         jsonb       NOT NULL,
    attempts        integer     NOT NULL DEFAULT 0,
    max_attempts    integer     NOT NULL DEFAULT 10,
    available_at    timestamptz NOT NULL DEFAULT now(),
    locked_until    timestamptz,
    delivered_at    timestamptz,
    dead_lettered_at timestamptz,
    last_error      text,
    created_at      timestamptz NOT NULL DEFAULT now()
);

-- Partial index: delivered/dead-lettered rows drop out immediately, keeping claims O(pending)
CREATE INDEX idx_outbox_pending
    ON outbox_events (available_at, id)
    WHERE delivered_at IS NULL AND dead_lettered_at IS NULL;

-- High-churn queue tables need aggressive autovacuum so dead tuples never accumulate
ALTER TABLE outbox_events SET (
    autovacuum_vacuum_scale_factor = 0.02,
    autovacuum_analyze_scale_factor = 0.01
);
```

Notice three deliberate choices:
1. **`locked_until` timestamp lease instead of `in_progress boolean`:** If a worker gets `kill -9`'d mid-delivery, the lease expires automatically after 30 seconds and another worker reclaims the row.
2. **Partial index `WHERE delivered_at IS NULL AND dead_lettered_at IS NULL`:** Even if you keep 5 million historical rows for 7 days, the hot worker index only indexes the handful of active rows.
3. **Explicit `dead_lettered_at`:** Poison events that fail `max_attempts` times stop burning retries and show up clearly for operator inspection instead of silently looping forever.

## Step 2: Atomic enqueue inside your business transaction

Write your business record and the outbox event using the exact same `&mut Transaction<'_, Postgres>` ([passing `sqlx::Transaction` cleanly in Rust](@/posts/passing-sqlx-transaction-across-rust-service-layers.md)):

```rust
let mut tx = pool.begin().await?;

sqlx::query!("INSERT INTO payments (id, tenant_id, amount_cents) VALUES ($1, $2, $3)",
    payment_id, tenant_id, amount_cents)
    .execute(&mut *tx)
    .await?;

sqlx::query!(
    "INSERT INTO outbox_events (id, tenant_id, topic, payload) VALUES ($1, $2, 'payment.succeeded', $3)",
    Uuid::new_v4(),
    tenant_id,
    serde_json::json!({ "payment_id": payment_id, "amount_cents": amount_cents }),
)
.execute(&mut *tx)
.await?;

tx.commit().await?;
```

Either **both** rows commit, or **neither** does. Dual-write bugs become structurally impossible.

## Step 3: Concurrent Rust worker loop (`FOR UPDATE SKIP LOCKED`)

Multiple worker instances can run in parallel without stepping on each other using `FOR UPDATE SKIP LOCKED` inside a short claim transaction—then performing every HTTP call **completely outside** the database transaction:

```rust
use sqlx::PgPool;
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

struct ClaimedEvent {
    id: Uuid,
    topic: String,
    payload: serde_json::Value,
    attempts: i32,
    max_attempts: i32,
}

pub async fn run_outbox_worker(
    pool: PgPool,
    http: reqwest::Client,
    shutdown: CancellationToken,
) {
    loop {
        if shutdown.is_cancelled() {
            break;
        }

        let batch = match claim_batch(&pool).await {
            Ok(rows) if !rows.is_empty() => rows,
            Ok(_) => {
                // Sleep briefly (or race against PgListener::try_recv wakeup!)
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_millis(500)) => continue,
                }
            }
            Err(err) => {
                tracing::error!(error = ?err, "outbox claim failed");
                tokio::time::sleep(Duration::from_secs(2)).await;
                continue;
            }
        };

        for ev in batch {
            // Network I/O happens OUTSIDE any Postgres transaction, with timeout < 30s lease!
            match deliver_webhook(&http, &ev).await {
                Ok(()) => {
                    let _ = sqlx::query!(
                        "UPDATE outbox_events SET delivered_at = now(), locked_until = NULL WHERE id = $1",
                        ev.id
                    )
                    .execute(&pool)
                    .await;
                }
                Err(err_msg) => {
                    let backoff_secs = (2_i64.pow(ev.attempts.min(8) as u32)).min(300);
                    let dead = ev.attempts >= ev.max_attempts;
                    let _ = sqlx::query!(
                        r#"
                        UPDATE outbox_events
                           SET locked_until     = NULL,
                               last_error       = $2,
                               dead_lettered_at = CASE WHEN $3 THEN now() ELSE NULL END,
                               available_at     = now() + make_interval(secs => $4::double precision)
                         WHERE id = $1
                        "#,
                        ev.id,
                        err_msg,
                        dead,
                        backoff_secs as f64,
                    )
                    .execute(&pool)
                    .await;
                }
            }
        }
    }
}

async fn claim_batch(pool: &PgPool) -> Result<Vec<ClaimedEvent>, sqlx::Error> {
    sqlx::query_as!(
        ClaimedEvent,
        r#"
        WITH next_batch AS (
            SELECT id
              FROM outbox_events
             WHERE delivered_at IS NULL
               AND dead_lettered_at IS NULL
               AND available_at <= now()
               AND (locked_until IS NULL OR locked_until < now())
             ORDER BY available_at, id
             LIMIT 16
             FOR UPDATE SKIP LOCKED
        )
        UPDATE outbox_events o
           SET locked_until = now() + interval '30 seconds',
               attempts     = o.attempts + 1
          FROM next_batch
         WHERE o.id = next_batch.id
        RETURNING o.id, o.topic, o.payload, o.attempts, o.max_attempts
        "#
    )
    .fetch_all(pool)
    .await
}
```

**Critical lease rule:** Ensure your `reqwest` timeout (e.g., `10s`) is **strictly shorter** than `locked_until` (`30s`), and send `ev.id` in an `Idempotency-Key` / `X-Webhook-Id` header so the receiver deduplicates retries cleanly (see [what is a webhook & retry-safe handlers](@/posts/what-is-a-webhook-and-webhook-vs-api.md) and [Stripe-style idempotency keys](@/posts/stripe-idempotency-keys-and-retry-safety.md)).

Want sub-10 ms wakeup latency instead of 500 ms polling? Emit `pg_notify('outbox_wake', '')` inside the enqueue transaction and wait on `tokio::select!` with [`PgListener::try_recv()`](@/posts/sqlx-pglistener-silently-drops-notifications.md)—while keeping the 500 ms–2 s poll fallback so a dropped `LISTEN` connection never stalls delivery!

## Step 4: Bounded pruning so the table never bloats

Schedule a periodic cleanup (e.g., a [systemd timer](@/posts/bulletproof-systemd-unit-files-for-web-services.md) or background loop) deleting delivered rows in bounded chunks of 1,000 so you never take long locks or spike WAL:

```sql
WITH old AS (
    SELECT id
      FROM outbox_events
     WHERE delivered_at < now() - interval '7 days'
     ORDER BY id
     LIMIT 1000
)
DELETE FROM outbox_events o
USING old
WHERE o.id = old.id;
```

## Step 5: The `kill -9` drill that proves durability

An outbox isn't durable because the SQL compiles. Run this automated drill before calling it production-ready:

1. Start your outbox worker against a mock receiver that sleeps 2 seconds on attempt #1, then returns `200 OK` on every attempt while recording received `Idempotency-Key`s.
2. Enqueue 50 business records + outbox rows in real transactions.
3. Wait until the worker claims the first batch (`locked_until IS NOT NULL`), then immediately send **`kill -9`** to the worker PID.
4. Restart the worker, wait for `locked_until` to expire, and assert:
   - All 50 outbox rows reach `delivered_at IS NOT NULL` (`0` stuck rows).
   - The mock receiver applied **exactly 50 unique events** (no lost events, no duplicate side effects).

## Polling Publisher vs. Transaction Log Tailing (CDC / Debezium)

In the classic microservices.io **transactional outbox pattern**, there are two ways to relay rows from `outbox_events` to downstream consumers:

| Relay architecture | How it works | Operational footprint | Best fit |
|---|---|---|---|
| **Polling publisher (`FOR UPDATE SKIP LOCKED`)** | Your Rust worker polls pending rows on an interval (optionally woken early by `LISTEN`/`NOTIFY`) | **Zero extra infra** (just PostgreSQL + your existing service binary) | 90% of SaaS backends, webhooks, emails, and job relays up to thousands of events/sec |
| **Transaction log tailing (CDC / Debezium)** | Reads PostgreSQL logical replication WAL slots and streams inserts into Kafka / NATS | Requires logical replication (`wal_level = logical`), replication-slot lag monitoring, and a CDC connector cluster | High-throughput event meshes already running Kafka with strict sub-50ms fan-out SLAs |

Start with the **`FOR UPDATE SKIP LOCKED` polling publisher** shown above: it requires no replication slots (which can fill your Postgres disk if a CDC consumer stalls!) and gives you explicit retry backoff, lease expiration, and dead-letter visibility inside plain SQL. You can add Debezium later without changing the `outbox_events` insert path.

## Frequently asked questions

**What problem does the transactional outbox pattern solve?**
It eliminates dual-write bugs between your database and external side effects (webhooks, emails, message brokers). Because the domain state change and the outbox event row commit inside the exact same PostgreSQL transaction, an event is never published for a rolled-back write and never silently lost if the server crashes right after `COMMIT`.

**Does an outbox guarantee exactly-once delivery?**
It guarantees **at-least-once delivery**. If the worker delivers the HTTP request and crashes before writing `delivered_at`, the row will be retried after the lease expires. Pair the outbox with an idempotency key on the receiver to get end-to-end exactly-once *effect*.

**How do we keep the outbox table from bloating?**
Delete delivered rows once `delivered_at < now() - interval '7 days'` in bounded batches (`LIMIT 1000`) or archive them, use a partial index `WHERE delivered_at IS NULL` so active claims stay tiny, and lower `autovacuum_vacuum_scale_factor` on the outbox table.

**Why use `locked_until` instead of a boolean `in_progress` column in an outbox table?**
If a worker dies from `kill -9` or an OOM kill while delivering an event, a boolean `in_progress = true` stays stuck forever. A timestamp lease (`locked_until = now() + interval '30 seconds'`) expires automatically so another worker reclaims and finishes the delivery.
