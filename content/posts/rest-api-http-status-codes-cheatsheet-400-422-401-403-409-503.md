+++
title = "REST API HTTP status codes cheatsheet: 400 vs 422, 401 vs 403, 409 vs 429, 503"
description = "Copy-ready REST API HTTP status codes reference: 200 vs 201 vs 204, 400 vs 422, 401 vs 403, 409 vs 429, 503 + Retry-After, and consistent JSON envelopes."
date = 2026-12-05T12:40:00-05:00

[taxonomies]
tags = ["architecture", "web", "reliability", "security"]

[extra]
kind = "guide"
seo_title = "REST API HTTP Status Codes Reference: 400 vs 422 & More"
related = ["axum-intoresponse-error-handling-mapping-sqlx-postgres-errors", "api-rate-limiting-implementation", "stripe-idempotency-keys-and-retry-safety"]

[[extra.faqs]]
q = "What is the difference between HTTP 401 Unauthorized and 403 Forbidden?"
a = "401 Unauthorized means the client is not authenticated (missing, expired, or invalid credentials—'who are you?'). 403 Forbidden means the server knows who you are, but your account or token lacks permission for this action ('you cannot do this')."

[[extra.faqs]]
q = "When should a REST API return 400 Bad Request vs 422 Unprocessable Entity?"
a = "Return 400 Bad Request when the HTTP request itself is syntactically broken (malformed JSON, invalid UTF-8, missing Content-Type, bad UUID format). Return 422 Unprocessable Entity when the JSON parses cleanly, but semantic or business-rule validation fails (such as a negative transfer amount or invalid email domain)."

[[extra.faqs]]
q = "Should a rate-limited or overloaded API return 429 or 503?"
a = "Return 429 Too Many Requests when a specific client or tenant exceeded its quota/rate limit. Return 503 Service Unavailable when the server itself is overloaded, draining, or unable to reach a dependency. Include a Retry-After header on both."

[[extra.faqs]]
q = "When should an API return 200 OK vs 201 Created vs 204 No Content?"
a = "Return 200 OK for successful reads and updates that return a response body, 201 Created (ideally with a Location header and the created JSON resource) when a POST creates a new record, and 204 No Content with an empty body for successful DELETE calls or void actions."
+++

Most API bugs aren't caused by picking the wrong framework—they happen when an API returns `200 OK` with `{"error": "failed"}`, returns `500` for a duplicate email, or drops a TCP socket instead of returning `503 Service Unavailable`.

HTTP status codes exist so **browsers, proxies, retry libraries, and monitoring tools know what to do without parsing custom prose.** Across our Rust APIs ([Colophon CMS](@/colophon/_index.md), [Service Monitor](@/service-monitor/_index.md), [Durable Runner](@/durable-runner/_index.md), and [Payment Sandbox](@/payment-sandbox/_index.md)), we keep status codes predictable and pair every non-`2xx` with one stable JSON envelope.

Bookmark this as a clean **REST API HTTP status code reference**.

## The 16 HTTP status codes that actually matter

| Status | Name | When to return it | Client should retry? | Required / useful headers |
|---:|---|---|---|---|
| **`200`** | `OK` | Successful `GET`, `PUT`, `PATCH`, or synchronous `POST` returning a body | N/A | `ETag`, `Cache-Control` |
| **`201`** | `Created` | `POST` created a brand-new resource | N/A | `Location: /api/v1/items/{id}` |
| **`202`** | `Accepted` | Request durably queued for asynchronous processing (e.g., background job) | N/A | Return job ID / status URL in body |
| **`204`** | `No Content` | Successful `DELETE` or state toggle with **no response body** | N/A | *(No `Content-Type` / empty body)* |
| **`400`** | `Bad Request` | Broken syntax: malformed JSON, invalid query param type, bad UUID | **No** (fix request) | — |
| **`401`** | `Unauthorized` | Missing, expired, or invalid auth token / session cookie | **Only** after refreshing auth | `WWW-Authenticate` |
| **`403`** | `Forbidden` | Authenticated caller lacks role/scope/tenant permission | **No** | — |
| **`404`** | `Not Found` | Resource ID does not exist (or hidden across tenant boundaries!) | **No** | — |
| **`409`** | `Conflict` | State conflict: duplicate slug/email (`23505`), version mismatch, or in-flight idempotency key | **Only** on in-flight lock / optimistic retry | `Retry-After` (if `in_progress`) |
| **`413`** | `Payload Too Large` | Request body exceeded explicit size cap (e.g. `> 1 MiB`) | **No** | — |
| **`415`** | `Unsupported Media Type` | Client sent `text/plain` to an `application/json` endpoint | **No** | — |
| **`422`** | `Unprocessable Entity` | Valid JSON, failed domain/field validation (or idempotency payload mismatch) | **No** (fix fields) | — |
| **`429`** | `Too Many Requests` | Caller exceeded per-tenant / per-IP rate limit | **Yes**, after backoff | **`Retry-After`** |
| **`500`** | `Internal Server Error` | Unexpected server bug or unhandled crash | **Only** if idempotent | *(Never leak stack traces/SQL!)* |
| **`502`** | `Bad Gateway` | Reverse proxy got an invalid/dropped response from upstream app | **Yes** (if idempotent) | — |
| **`503`** | `Service Unavailable` | Server at capacity, pool saturated, or draining during deploy | **Yes**, after backoff | **`Retry-After`** |

## The four pairs developers confuse most

### 1. `401 Unauthorized` vs. `403 Forbidden` (and `404` for tenant hiding)
- **`401` = "Who are you?"** (No cookie/token, expired JWT, revoked API key → UI redirects to `/login`).
- **`403` = "I know who you are, and you're not allowed."** (An `editor` role attempting an `owner`-only billing or delete action → UI shows a permission error, *not* a login loop!).
- **Multi-tenant security tip:** When Tenant A requests `GET /api/v1/documents/<tenant_b_id>`, return **`404 Not Found`** (not `403`), so you never confirm whether another tenant's resource ID exists.

### 2. `400 Bad Request` vs. `422 Unprocessable Entity`
- **`400`:** Broken wire format (`{"amount":` truncated JSON, `?limit=abc`, malformed UUID).
- **`422`:** Well-formed JSON that violates your domain rules (`{"amount_cents": -500}`, end date before start date, or reusing an [idempotency key with a different payload](@/posts/stripe-idempotency-keys-and-retry-safety.md)).

### 3. `409 Conflict` vs. `429 Too Many Requests`
- **`409`:** Resource state conflict—duplicate unique key (PostgreSQL `23505`), stale `If-Match` / `ETag` optimistic-lock version, or a concurrent retry hitting an `in_progress` idempotency lock.
- **`429`:** Quota or rate limit exceeded (always pair with `Retry-After`—see [API rate limiting implementation](@/posts/api-rate-limiting-implementation.md)).

### 4. `503 Service Unavailable` vs. dropping the TCP connection
In [Durable Runner](@/durable-runner/_index.md), our load-test gate enforces an explicit rule: **a TCP reset or EOF is never an honest refusal.** When a server hits its concurrency ceiling or database pool limit, returning **`503 Service Unavailable` + `Retry-After: 1`** lets clients and monitors tell controlled backpressure apart from a process crash!

## One consistent JSON error envelope

Never make frontend or SDK callers parse three different error shapes. Return one predictable envelope across every `4xx` and `5xx`:

```json
{
  "code": "validation_error",
  "message": "One or more fields failed validation.",
  "fields": {
    "interval_secs": "Must be between 10 and 3600."
  },
  "request_id": "req_01J9XK2M8P"
}
```

- **`code`:** stable, snake_case machine identifier clients can branch on safely.
- **`message`:** safe human-readable explanation (never raw SQL, stack traces, or hostnames).
- **`request_id`:** correlates the exact failure in server logs without exposing internals.

*(Using Rust + Axum + SQLx? Copy our full [Axum `IntoResponse` & PostgreSQL SQLSTATE mapping reference](@/posts/axum-intoresponse-error-handling-mapping-sqlx-postgres-errors.md).)*

## Frequently asked questions

**What is the difference between HTTP `401 Unauthorized` and `403 Forbidden`?**
`401 Unauthorized` means the client is not authenticated (missing, expired, or invalid credentials—"who are you?"). `403 Forbidden` means the server knows who you are, but your account or token lacks permission for this action ("you cannot do this").

**When should a REST API return `400 Bad Request` vs. `422 Unprocessable Entity`?**
Return `400 Bad Request` when the HTTP request itself is syntactically broken (malformed JSON, invalid UTF-8, missing `Content-Type`, bad UUID format). Return `422 Unprocessable Entity` when the JSON parses cleanly, but semantic or business-rule validation fails (such as a negative transfer amount or invalid email domain).

**Should a rate-limited or overloaded API return `429` or `503`?**
Return `429 Too Many Requests` when a specific client or tenant exceeded its quota/rate limit. Return `503 Service Unavailable` when the server itself is overloaded, draining, or unable to reach a dependency. Include a `Retry-After` header on both.

**When should an API return `200 OK` vs. `201 Created` vs. `204 No Content`?**
Return `200 OK` for successful reads and updates that return a response body, `201 Created` (ideally with a `Location` header and the created JSON resource) when a `POST` creates a new record, and `204 No Content` with an empty body for successful `DELETE` calls or void actions.
