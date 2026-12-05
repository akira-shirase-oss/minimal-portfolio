+++
title = "Axum IntoResponse error handling: mapping sqlx & PostgreSQL errors to clean HTTP JSON"
description = "Copy-ready Rust Axum IntoResponse error handling pattern plus a complete PostgreSQL SQLSTATE (23505, 23503, 40P01, 42501) to HTTP status mapping reference."
date = 2026-12-05T12:05:00-05:00

[taxonomies]
tags = ["rust", "postgres", "architecture", "reliability"]

[extra]
kind = "guide"
seo_title = "Axum IntoResponse Error Handling & Postgres SQLSTATE Map"
related = ["rust-axum-tokio-sqlx-production-guide", "passing-sqlx-transaction-across-rust-service-layers", "rest-api-http-status-codes-cheatsheet-400-422-401-403-409-503"]

[[extra.faqs]]
q = "How do you map sqlx::Error to HTTP status codes in Rust Axum?"
a = "Define one domain AppError enum that implements axum::response::IntoResponse and From<sqlx::Error>. Match sqlx::Error::RowNotFound to 404, PoolTimedOut to 503 Service Unavailable, and sqlx::Error::Database(db_err) by db_err.code() SQLSTATE—such as 23505 (unique violation) to 409 Conflict."

[[extra.faqs]]
q = "Should an Axum API return raw sqlx::Error strings in HTTP responses?"
a = "Never. Raw PostgreSQL errors leak table names, constraint names, SQL fragments, and internal host details to clients. Log the full internal error with tracing::error! on the server and return a stable, sanitized JSON error envelope ({ code, message }) to the caller."

[[extra.faqs]]
q = "What HTTP status code should PostgreSQL error 23505 (unique_violation) return?"
a = "Return HTTP 409 Conflict with a machine-readable code (like slug_already_exists or duplicate_resource) when a client attempts to create a conflicting unique resource."

[[extra.faqs]]
q = "What HTTP status code should sqlx::Error::PoolTimedOut return?"
a = "Return HTTP 503 Service Unavailable with a Retry-After header so clients and load balancers know the server is temporarily saturated rather than permanently broken (500)."
+++

Every Rust Axum + SQLx codebase hits the same awkward week: handlers return `Result<Json<T>, (StatusCode, String)>`, someone maps `sqlx::Error` with `.map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))`, and suddenly a duplicate email signup returns **`500 Internal Server Error`** with a raw PostgreSQL constraint name leaked straight into the browser!

Across our Rust services ([Colophon CMS](@/colophon/_index.md), [Payment Sandbox](@/payment-sandbox/_index.md), [Service Monitor](@/service-monitor/_index.md), and [AI Operations Layer](@/ai-operations-layer/_index.md)), one small `AppError` enum + `IntoResponse` implementation eliminates all of that boilerplate and keeps every API response consistent, sanitized, and testable.

Bookmark this as a copy-ready **PostgreSQL SQLSTATE → HTTP Status reference** and Axum error template.

## PostgreSQL SQLSTATE → HTTP status code reference

| PostgreSQL SQLSTATE | Postgres Name | What happened | HTTP Status | Recommended API `code` |
|---|---|---|---:|---|
| **`23505`** | `unique_violation` | Duplicate email, slug, or idempotency key | **`409`** | `conflict` / `already_exists` |
| **`23503`** | `foreign_key_violation` | Referenced parent ID does not exist (or child prevents delete) | **`409` or `422`** | `invalid_reference` / `in_use` |
| **`23502`** | `not_null_violation` | Required field missing (usually app validation gap) | **`422` or `500`** | `validation_error` |
| **`23514`** | `check_violation` | Domain invariant failed (e.g., negative amount, invalid status) | **`422`** | `validation_error` |
| **`22P02`** | `invalid_text_representation` | Malformed UUID, integer, or enum string | **`400`** | `invalid_input` |
| **`42501`** | `insufficient_privilege` | Role/RLS policy denied the read or write | **`403`** | `forbidden` |
| **`40001`** | `serialization_failure` | Serializable isolation conflict (safe to retry!) | **`409` or `503`** | `retry_conflict` |
| **`40P01`** | `deadlock_detected` | Lock-order deadlock (safe to retry; fix lock order!) | **`503`** | `transient_conflict` |
| **`55P03`** | `lock_not_available` | `NOWAIT` / `lock_timeout` exceeded | **`503`** | `resource_busy` |
| **`57014`** | `query_canceled` | `statement_timeout` hit | **`504` or `503`** | `query_timeout` |
| **`53300`** | `too_many_connections` | Postgres connection limit saturated | **`503`** | `service_unavailable` |

*(For the broader REST status code contract across all endpoints, see our [REST API HTTP status codes cheatsheet](@/posts/rest-api-http-status-codes-cheatsheet-400-422-401-403-409-503.md).)*

## Copy-ready `AppError` + `IntoResponse` for Rust Axum + SQLx

```rust
use axum::{
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Serialize;

#[derive(Debug)]
pub enum AppError {
    BadRequest(&'static str, String),
    Unauthorized,
    Forbidden,
    NotFound(&'static str),
    Conflict(&'static str, String),
    Unprocessable(&'static str, String),
    ServiceUnavailable(&'static str, u32), // (code, retry_after_secs)
    Internal(anyhow::Error),
}

#[derive(Serialize)]
struct ErrorBody {
    code: &'static str,
    message: String,
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        match self {
            AppError::BadRequest(code, message) => (
                StatusCode::BAD_REQUEST,
                Json(ErrorBody { code, message }),
            )
                .into_response(),

            AppError::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                Json(ErrorBody {
                    code: "unauthorized",
                    message: "Authentication required.".into(),
                }),
            )
                .into_response(),

            AppError::Forbidden => (
                StatusCode::FORBIDDEN,
                Json(ErrorBody {
                    code: "forbidden",
                    message: "You do not have permission to perform this action.".into(),
                }),
            )
                .into_response(),

            AppError::NotFound(code) => (
                StatusCode::NOT_FOUND,
                Json(ErrorBody {
                    code,
                    message: "Requested resource was not found.".into(),
                }),
            )
                .into_response(),

            AppError::Conflict(code, message) => (
                StatusCode::CONFLICT,
                Json(ErrorBody { code, message }),
            )
                .into_response(),

            AppError::Unprocessable(code, message) => (
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(ErrorBody { code, message }),
            )
                .into_response(),

            AppError::ServiceUnavailable(code, retry_after) => {
                let mut res = (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(ErrorBody {
                        code,
                        message: "Service temporarily busy. Please retry.".into(),
                    }),
                )
                    .into_response();
                if let Ok(val) = HeaderValue::from_str(&retry_after.to_string()) {
                    res.headers_mut().insert(header::RETRY_AFTER, val);
                }
                res
            }

            AppError::Internal(err) => {
                // Log full detail internally; NEVER leak SQL or stack details to caller
                tracing::error!(error = ?err, "unhandled internal server error");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(ErrorBody {
                        code: "internal_error",
                        message: "An unexpected internal error occurred.".into(),
                    }),
                )
                    .into_response()
            }
        }
    }
}
```

### Automatic `From<sqlx::Error>` mapping

Now map `sqlx::Error` once in one place so every Axum handler can simply use `?`:

```rust
impl From<sqlx::Error> for AppError {
    fn from(err: sqlx::Error) -> Self {
        match err {
            sqlx::Error::RowNotFound => AppError::NotFound("not_found"),
            sqlx::Error::PoolTimedOut => AppError::ServiceUnavailable("db_busy", 1),
            sqlx::Error::Database(ref db_err) => match db_err.code().as_deref() {
                Some("23505") => {
                    // Optionally inspect db_err.constraint() for exact domain codes
                    let code = match db_err.constraint() {
                        Some("users_email_key") => "email_already_registered",
                        Some("posts_slug_key") => "slug_already_exists",
                        _ => "conflict",
                    };
                    AppError::Conflict(code, "A conflicting record already exists.".into())
                }
                Some("23503") => AppError::Unprocessable(
                    "invalid_reference",
                    "Referenced resource does not exist or is still in use.".into(),
                ),
                Some("23514") => AppError::Unprocessable(
                    "validation_error",
                    "Request violates a data integrity constraint.".into(),
                ),
                Some("22P02") => AppError::BadRequest(
                    "invalid_input",
                    "One or more fields have an invalid format.".into(),
                ),
                Some("42501") => AppError::Forbidden,
                Some("40001") | Some("40P01") | Some("55P03") | Some("53300") => {
                    AppError::ServiceUnavailable("transient_db_error", 1)
                }
                _ => AppError::Internal(err.into()),
            },
            _ => AppError::Internal(err.into()),
        }
    }
}
```

### How clean your Axum handler becomes

```rust
pub async fn create_entry(
    State(pool): State<PgPool>,
    Json(req): Json<CreateEntry>,
) -> Result<(StatusCode, Json<Entry>), AppError> {
    let entry = sqlx::query_as!(
        Entry,
        "INSERT INTO entries (id, slug, title) VALUES ($1, $2, $3) RETURNING id, slug, title",
        Uuid::new_v4(),
        req.slug,
        req.title,
    )
    .fetch_one(&pool)
    .await?; // 23505 -> 409 JSON, PoolTimedOut -> 503 + Retry-After automatically!

    Ok((StatusCode::CREATED, Json(entry)))
}
```

## Two subtle traps to test

1. **Always test that `500` bodies never contain SQL or table names.** Add an integration test that triggers an unhandled DB error and asserts the HTTP response body does *not* contain `"relation"`, `"constraint"`, or `"SELECT"`.
2. **Don't forget JSON extractor errors (`JsonRejection`).** Axum's built-in `Json<T>` returns plain text (`text/plain`) on malformed JSON unless you wrap it in a custom `ApiJson<T>` extractor that converts `JsonRejection` into `AppError::BadRequest("invalid_json", ...)`—keeping your error envelope 100% JSON even on bad payloads (see [Rust Axum + Tokio + SQLx production traps](@/posts/rust-axum-tokio-sqlx-production-guide.md)).

## Frequently asked questions

**How do you map `sqlx::Error` to HTTP status codes in Rust Axum?**
Define one domain `AppError` enum that implements `axum::response::IntoResponse` and `From<sqlx::Error>`. Match `sqlx::Error::RowNotFound` to `404`, `PoolTimedOut` to `503 Service Unavailable`, and `sqlx::Error::Database(db_err)` by `db_err.code()` SQLSTATE—such as `23505` (unique violation) to `409 Conflict`.

**Should an Axum API return raw `sqlx::Error` strings in HTTP responses?**
Never. Raw PostgreSQL errors leak table names, constraint names, SQL fragments, and internal host details to clients. Log the full internal error with `tracing::error!` on the server and return a stable, sanitized JSON error envelope (`{ code, message }`) to the caller.

**What HTTP status code should PostgreSQL error `23505` (`unique_violation`) return?**
Return HTTP `409 Conflict` with a machine-readable code (like `slug_already_exists` or `duplicate_resource`) when a client attempts to create a conflicting unique resource.

**What HTTP status code should `sqlx::Error::PoolTimedOut` return?**
Return HTTP `503 Service Unavailable` with a `Retry-After` header so clients and load balancers know the server is temporarily saturated rather than permanently broken (`500`).
