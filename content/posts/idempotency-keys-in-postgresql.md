+++
title = "Idempotency keys in PostgreSQL: exact schema and retry safety"
description = "Implement idempotent HTTP APIs in PostgreSQL so retried payments and webhooks never run twice—handling concurrent races and payload mismatches."
date = 2026-11-22T09:20:00-05:00
updated = 2026-12-07

[taxonomies]
tags = ["postgres", "rust", "reliability", "architecture"]

[extra]
seo_title = "Idempotency Keys in PostgreSQL & Stripe-Style Retry Safety"
kind = "guide"
+++

**An idempotency key guarantees that retrying the same `POST` request executes the side effect once and returns the exact same response.** To make it safe under real network failures and concurrent retries, store the key, a SHA-256 hash of the request payload, and the final HTTP response inside PostgreSQL in the **same transaction** as your business write—and reject any reuse of the same key with a different request body (`409 Conflict`).

Networks drop responses all the time. A client sends `POST /payments` or `POST /jobs`, your server commits the work, and the TCP connection resets before the `200 OK` reaches the caller. The client has no way to tell whether the request failed before or after the commit, so it retries. Without idempotency keys, retries double-charge customers, fire duplicate webhooks, or enqueue the same job twice.

## The 4 failure modes naive idempotency misses

Most tutorials show a simple `SELECT` followed by an `INSERT`. That breaks in production in four ways:

1. **Concurrent double-click race:** Two identical requests arrive 2 milliseconds apart. Both run `SELECT`, see no row, and both execute the charge.
2. **Same key, different payload:** A buggy client reuses `Idempotency-Key: order-123` for a $500 request after previously sending a $50 request. Silently returning the $50 receipt hides a serious bug.
3. **Crash mid-flight:** The server inserts the key, crashes before finishing the external call or committing, and leaves the key stuck forever.
4. **Unbounded table growth:** Idempotency keys accumulate forever until the table bloats and slows down writes.

## The exact PostgreSQL schema

Scope every key to the caller (tenant/account) and endpoint, store a `request_hash` to catch payload mismatches, and record an `expires_at` timestamp so a background sweep can prune old keys cleanly:

```sql
CREATE TABLE idempotency_keys (
    tenant_id       uuid        NOT NULL,
    idempotency_key text        NOT NULL,
    request_hash    bytea       NOT NULL,
    status_code     smallint    NOT NULL,
    response_body   jsonb       NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    expires_at      timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, idempotency_key)
);

CREATE INDEX idx_idempotency_expires_at
    ON idempotency_keys (expires_at);
```

Notice the composite primary key `(tenant_id, idempotency_key)`: one tenant's key can never collide with or read another tenant's cached response.

## Handling concurrent retries safely inside one transaction

When the side effect itself lives in PostgreSQL (like committing a payment journal entry in [Payment Sandbox](@/payment-sandbox/_index.md) or creating a publish changeset in [Colophon CMS](@/colophon/_index.md)), the cleanest pattern is **insert-first or advisory-lock inside a single database transaction**:

```sql
-- Inside BEGIN ... COMMIT
INSERT INTO idempotency_keys (
    tenant_id, idempotency_key, request_hash,
    status_code, response_body, expires_at
)
VALUES ($1, $2, $3, 0, '{}'::jsonb, now() + interval '24 hours')
ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
RETURNING idempotency_key;
```

Here is what happens for every possible case:

1. **`RETURNING` gives you the key (you won the race):**
   - Execute your business writes (insert journal entries, queue outbox row) in the **same transaction**.
   - `UPDATE idempotency_keys SET status_code = $4, response_body = $5 WHERE tenant_id = $1 AND idempotency_key = $2`.
   - `COMMIT`. If anything fails before `COMMIT`, Postgres rolls back both the business write *and* the idempotency row—so the client can safely retry with the exact same key.

2. **`RETURNING` is empty (a duplicate arrived):**
   - Because Postgres holds a row lock on the uncommitted `INSERT` from request #1, a concurrent request #2 automatically **waits** until request #1 commits or rolls back—eliminating the double-execution race.
   - Once unblocked, `SELECT request_hash, status_code, response_body FROM idempotency_keys WHERE tenant_id = $1 AND idempotency_key = $2`.
   - If the stored `request_hash` does not match the incoming request's hash, return **`409 Conflict`** (or `422 Unprocessable Entity`) with a clear error code—never silently return the old response.
   - Otherwise, replay the stored `status_code` and `response_body` verbatim.

## What if the side effect calls an external API?

Never hold a PostgreSQL transaction open while making an HTTP call to Stripe, an email provider, or a webhook receiver. Instead, combine idempotency keys with the **transactional outbox pattern**:

1. Inside the fast Postgres transaction, record the idempotency key **and** insert a pending row into an `outbox` table, then `COMMIT` immediately.
2. A background worker claims the outbox row, forwards the **same idempotency key** to the downstream provider, and marks the row delivered.

That way your API stays fast, your Postgres connection pool never stalls on slow third-party APIs, and crashes never leave half-committed state behind.


## The Stripe-style four-state retry contract & error-caching rules

In payment and checkout APIs (like our [Payment Sandbox](@/payment-sandbox/_index.md) double-entry PostgreSQL ledger), there are **four** distinct outcomes for `(tenant_id, idempotency_key)`—not two:

| Server state for `(tenant_id, idempotency_key)` | Payload SHA-256 matches? | Exact HTTP response |
|---|---|---|
| **1. Key never seen before** | N/A | Claim atomically (`in_progress`), execute work, store response, return result |
| **2. Key already `completed`** | **Yes** | Replay exact stored HTTP status & body (`Idempotent-Replayed: true`) — zero side effects |
| **3. Key `completed` or `in_progress`** | **No (mismatch!)** | Reject immediately with **`422 Unprocessable Entity`** (`idempotency_key_payload_mismatch`) |
| **4. Key currently `in_progress` (concurrent retry)** | **Yes** | Return **`409 Conflict`** (`Retry-After: 1`) while `locked_until > now()` |

Three subtle rules prevent double-charges and poisoned keys:
1. **Never cache transient `500`/`502`/`503` errors as `completed`.** Release or mark `failed_retryable` if no upstream side effect occurred so the client's retry can actually succeed.
2. **Use a `locked_until` lease for crash recovery.** If a worker dies mid-`in_progress` after calling an external processor, reclaim only after `locked_until <= now()` by querying/retrying downstream with the **same idempotency key**—never firing a brand-new unkeyed charge.
3. **Defense in depth:** Pair the idempotency table with a `UNIQUE` constraint on `(payment_id, event_type)` inside your ledger ([double-entry accounting enforced by PostgreSQL triggers](@/posts/double-entry-accounting-postgresql-triggers.md)) and a concurrency test firing 10 parallel retries with the same `Idempotency-Key` asserting exactly 1 debit row:

```sql
-- Atomic lease claim: only one concurrent retry wins RETURNING;
-- losers inspect status + request_hash to return 422, 409, or the cached response.
INSERT INTO idempotency_keys (
    tenant_id, idempotency_key, request_hash, status, locked_until
)
VALUES ($1, $2, $3, 'in_progress', now() + interval '60 seconds')
ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
RETURNING idempotency_key;
```

```bash
# Quick concurrent-retry smoke test against a local payment endpoint:
# fire 8 identical POSTs with the same Idempotency-Key in parallel and verify
# exactly one debit exists in Postgres afterward.
KEY="idem-$(uuidgen)"
seq 1 8 | xargs -P 8 -I{} curl -sS -o /dev/null -w '%{http_code}\n' \
  -X POST http://127.0.0.1:8080/v1/payments \
  -H "Idempotency-Key: $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"amount_cents":4900,"currency":"USD"}'
```

## Frequently asked questions

**How long should idempotency keys be retained?**
24 hours is the standard baseline for interactive API retries (Stripe uses 24 hours). For webhook receivers or asynchronous batch jobs that may retry over a weekend outage, keep keys for 7 to 30 days and prune expired rows in bounded batches.

**Should `GET` or `DELETE` endpoints require an idempotency key?**
`GET` is read-only and naturally idempotent. `POST` endpoints that create resources, move money, or trigger external side effects are where idempotency keys matter most.
