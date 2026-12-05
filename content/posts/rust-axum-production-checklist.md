+++
title = "Rust Axum production checklist: timeouts, body limits, and shutdown"
description = "Concrete defaults that turn an Axum prototype into a hardened Rust HTTP service: body limits, timeouts, keep-alive alignment, 503 shedding, shutdown."
date = 2026-11-23T12:00:00-05:00
updated = 2026-12-05

[taxonomies]
tags = ["rust", "reliability", "security", "architecture"]

[extra]
seo_title = "Rust Axum Production Checklist: Timeouts & Shutdown"
kind = "guide"
related = ["rust-axum-tokio-sqlx-production-guide", "axum-intoresponse-error-handling-mapping-sqlx-postgres-errors", "hyper-header-read-timeout-kills-idle-keep-alive"]

[[extra.faqs]]
q = "What Tower middleware should every production Rust Axum router include?"
a = "At minimum, configure DefaultBodyLimit (to reject oversized payloads before allocation), TimeoutLayer (hard per-request cap), explicit admission/concurrency bounds (returning 503 with Retry-After instead of OOM), and graceful shutdown with CancellationToken for long-lived SSE streams."

[[extra.faqs]]
q = "How is this Axum checklist different from a Tokio and SQLx concurrency deep dive?"
a = "This page is a rapid pre-launch middleware and HTTP server checklist (timeouts, body limits, keep-alive, graceful shutdown, and curl verification). For deeper database pool starvation, spawn_blocking, and async cache race patterns, read our companion Rust Axum + Tokio + SQLx production guide."

[[extra.faqs]]
q = "Why do Axum servers return random 502 errors behind Caddy or Nginx?"
a = "Usually because hyper's default 30-second header_read_timeout closes idle keep-alive sockets before the reverse proxy's upstream keepalive timer expires. Set your proxy's upstream keepalive below Axum/hyper's idle timeout."
+++

> **Scope note:** Use this page as your **rapid pre-launch HTTP & middleware checklist**. For deeper Tokio worker blocking, SQLx pool starvation, and async cache races, see our companion [Rust Axum + Tokio + SQLx concurrency guide](@/posts/rust-axum-tokio-sqlx-production-guide.md).

Axum gets you from `cargo new` to a fast HTTP server in 30 lines. Out of the box, though, an unconfigured server is trusting: it accepts large request bodies on custom extractors, leaves per-request durations unbounded, lets idle keep-alive timers race your reverse proxy, and hangs on `SIGTERM` whenever an SSE stream stays open.

This is the exact production baseline we apply from milestone 0 across every Rust + Axum service in this workspace ([Colophon CMS](@/colophon/_index.md), [Service Monitor](@/service-monitor/_index.md), [Durable Runner](@/durable-runner/_index.md), and [Payment Sandbox](@/payment-sandbox/_index.md)). Every item below includes both the exact Rust code and the verification command that proves the control actually fires.

## Production defaults at a glance

| Layer | Default in bare Axum | Production setting | What breaks if omitted |
|---|---|---|---|
| **Request body size** | 2 MiB on `Bytes`/`Json`; **unbounded** on `Request::into_body()` | `DefaultBodyLimit::max(256 * 1024)` + stricter per-route limits (`64 KiB` on `/login`) | Single `POST` exhausts RAM or spikes allocations |
| **Header read timeout** | 30 s default when timer enabled in `hyper` | Explicit bound + reverse-proxy `keepalive` set **strictly lower** | Slowloris FD exhaustion *or* intermittent proxy `502` / `k6` status `0` |
| **Per-request deadline** | **None** | `TimeoutLayer::new(Duration::from_secs(15))` + per-query DB timeout | Hung upstream call pins worker & pool slots indefinitely |
| **Overload admission** | Unbounded task spawning | Bounded Tokio `Semaphore` returning **`503` + `Retry-After`** | Latency collapse, OOM kill, or TCP resets under burst |
| **Graceful shutdown** | Waits forever on open SSE / WebSocket streams | `CancellationToken` broadcast on `SIGTERM` + hard drain ceiling (`<= 15s`) | Every deploy stalls until `systemd` `SIGKILL`s in-flight requests |
| **Error responses** | Plain-text rejections (`JsonRejection`) | Uniform JSON `AppError` envelope (never leaks SQL/stack traces) | Clients crash parsing plain text; internals leak on `500` |

## 1. Bound every request body explicitly (router + per-route)

Axum's built-in `Bytes` and `Json` extractors enforce a 2 MiB limit, which is too generous for JSON auth endpoints and completely bypassed by custom streaming handlers using `Request::into_body()`.

Set a conservative global ceiling and attach tighter limits to sensitive sub-routers (and an explicit larger cap *only* on authenticated upload routes):

```rust
use axum::{
    extract::DefaultBodyLimit,
    routing::{get, post},
    Router,
};

let auth_routes = Router::new()
    .route("/api/v1/login", post(login))
    .layer(DefaultBodyLimit::max(16 * 1024)); // 16 KiB max for credentials

let upload_routes = Router::new()
    .route("/api/v1/media", post(upload_media))
    .layer(DefaultBodyLimit::max(10 * 1024 * 1024)); // 10 MiB explicit upload cap

let app = Router::new()
    .route("/healthz", get(healthz))
    .route("/api/v1/jobs", post(submit_job))
    .layer(DefaultBodyLimit::max(256 * 1024)) // 256 KiB global default
    .merge(auth_routes)
    .merge(upload_routes);
```

## 2. Bound headers, keep-alive alignment, and request duration

Two separate timeouts protect your server at two different layers:

1. **Connection / header timeout (`hyper`):** Slowloris clients trickle HTTP headers 1 byte per second to hold file descriptors open. When a timer is active on `hyper`, `header_read_timeout` (30 s default) also fires on **idle keep-alive connections between requests**. Always configure your reverse proxy (Caddy `transport http { keepalive 20s }` or Nginx `keepalive_timeout 20s`) **strictly shorter** than your Rust server's idle/header timeout so the proxy closes idle sockets cleanly instead of racing `hyper` ([full keep-alive teardown](@/posts/hyper-header-read-timeout-kills-idle-keep-alive.md)).
2. **Handler timeout (`tower-http`):** Wrap normal API routes with `TimeoutLayer` (keep long-lived SSE routes outside this layer so they don't get cut off at 15 seconds!).

Also set explicit deadlines on every outbound dependency:
- `reqwest::Client::builder().connect_timeout(Duration::from_secs(3)).timeout(Duration::from_secs(10))`
- `sqlx::postgres::PgPoolOptions::new().max_connections(20).acquire_timeout(Duration::from_secs(3))`

## 3. Shed load honestly with `503` + `Retry-After`

Under traffic spikes, a healthy Rust service never silently queues 50,000 futures until the Linux OOM killer fires, and never drops TCP connections without an HTTP answer. Put an explicit admission gate on mutating or expensive routes using a bounded Tokio `Semaphore`:

```rust
use axum::{
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;
use std::sync::Arc;
use tokio::sync::Semaphore;

#[derive(Clone)]
pub struct AppState {
    pub admission: Arc<Semaphore>,
}

pub async fn submit_job(
    axum::extract::State(state): axum::extract::State<AppState>,
    Json(payload): Json<serde_json::Value>,
) -> Response {
    let Ok(_permit) = state.admission.clone().try_acquire_owned() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::RETRY_AFTER, "1")],
            Json(json!({
                "code": "at_capacity",
                "message": "Server is temporarily at capacity. Retry shortly."
            })),
        )
            .into_response();
    };

    // `_permit` stays held until this handler returns (or drops on cancellation)
    let _ = payload;
    (StatusCode::ACCEPTED, Json(json!({ "status": "queued" }))).into_response()
}
```

Because `OwnedSemaphorePermit` releases on `Drop`, even a client disconnect mid-request immediately returns the capacity slot cleanly. Pair this with a uniform `AppError` enum mapping `sqlx::Error` (`23505` → `409`, `PoolTimedOut` → `503`)—copy our full [Axum `IntoResponse` & PostgreSQL SQLSTATE reference](@/posts/axum-intoresponse-error-handling-mapping-sqlx-postgres-errors.md).

## 4. Complete production `main.rs` wiring (graceful shutdown + SSE cancellation)

When `systemd` sends `SIGTERM` during a deploy, `axum::serve(...).with_graceful_shutdown(...)` stops accepting new sockets and waits for every in-flight response to finish. **If a client holds an open SSE stream, `with_graceful_shutdown` will hang forever unless you cancel that stream explicitly!** (Fixing that exact trap cut our live Colophon deploy failures from **3 / 407 probes over 12.9 s** down to **0 / 411 probes**—see [Axum graceful shutdown SSE 502 post-mortem](@/posts/axum-graceful-shutdown-sse-502.md).)

Here is the complete shutdown + middleware skeleton:

```rust
use axum::{
    extract::DefaultBodyLimit,
    http::StatusCode,
    routing::get,
    Router,
};
use std::{net::SocketAddr, time::Duration};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use tower_http::{timeout::TimeoutLayer, trace::TraceLayer};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let shutdown_token = CancellationToken::new();

    // Normal API routes get a hard 15s request timeout
    let api = Router::new()
        .route("/healthz", get(|| async { StatusCode::OK }))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::GATEWAY_TIMEOUT,
            Duration::from_secs(15),
        ))
        .layer(DefaultBodyLimit::max(256 * 1024));

    // Long-lived SSE streams stay outside TimeoutLayer, watching shutdown_token
    let streams = Router::new()
        .route("/api/v1/events", get(sse_handler))
        .with_state(shutdown_token.clone());

    let app = Router::new()
        .merge(api)
        .merge(streams)
        .layer(TraceLayer::new_for_http());

    let addr: SocketAddr = "127.0.0.1:8080".parse()?;
    let listener = TcpListener::bind(addr).await?;

    axum::serve(listener, app)
        .with_graceful_shutdown(wait_for_shutdown(shutdown_token))
        .await?;

    Ok(())
}

async fn wait_for_shutdown(token: CancellationToken) {
    let ctrl_c = async {
        tokio::signal::ctrl_c().await.expect("ctrl_c handler");
    };
    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("SIGTERM handler")
            .recv()
            .await;
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }

    // Cancel all SSE streams and background PgListener loops immediately
    token.cancel();
}
```

Bind to `127.0.0.1:8080` (loopback only!) behind Caddy and run under a hardened [systemd unit file](@/posts/bulletproof-systemd-unit-files-for-web-services.md) with `TimeoutStopSec=30` so every deploy drains cleanly.

## 5. Never block Tokio worker threads (and bound blocking concurrency)

CPU-heavy or synchronous operations—Argon2/bcrypt password hashing, image resizing, TLS key generation, `std::fs` calls, or embedded V8 execution—must never run directly inside an `async fn` handler. Push them to `tokio::task::spawn_blocking` *behind a dedicated semaphore* so a login flood cannot spawn 500 Argon2 threads and starve your entire VPS:

```rust
let permit = state.argon2_slots.clone().acquire_owned().await?;
let ok = tokio::task::spawn_blocking(move || {
    let _permit = permit;
    verify_password(&plain, &hash)
})
.await??;
```

## 6. Automated pre-ship verification (prove every control fails closed)

Never check off a production checklist by reading code alone. Run four concrete verification checks against your compiled release binary before deploy:

```bash
# 1. Oversized body MUST fail with 413 Payload Too Large (not 200 or 500)
python3 -c 'print("{" + "\"a\":\"" + "x"*400000 + "\"}")' \
  | curl -sS -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:8080/api/v1/jobs \
    -H 'Content-Type: application/json' --data-binary @-

# 2. Malformed JSON MUST return 400 JSON envelope (never 500 or stack trace)
curl -sS -i -X POST http://127.0.0.1:8080/api/v1/jobs \
  -H 'Content-Type: application/json' -d '{"broken":'

# 3. Verify idle keep-alive reuse behind Caddy (wait > proxy keepalive, then reuse)
curl -sS -o /dev/null -w '%{http_code}\n' https://app.example.com/healthz
```

And before calling any service production-ready:
- Run a [1,000,000-request k6 load + overload test](@/posts/load-testing-rust-axum-1m-requests-k6.md) verifying honest `503` load-shedding with zero status-`0` drops.
- Run your attack test suite (oversized body, slow header, auth bypass, spoofed `X-Forwarded-For`) backed by a [mutation proof](@/posts/proving-security-attack-tests-fail-with-mutation-harness.md) proving every test goes red if its protection is removed.

## Frequently asked questions

**What Tower middleware should every production Rust Axum router include?**
At minimum, configure `DefaultBodyLimit` (to reject oversized payloads before allocation), `TimeoutLayer` (hard per-request cap), explicit admission/concurrency bounds (returning `503` with `Retry-After` instead of OOM), and graceful shutdown with `CancellationToken` for long-lived SSE streams.

**How is this Axum checklist different from a Tokio and SQLx concurrency deep dive?**
This page is a rapid pre-launch middleware and HTTP server checklist (timeouts, body limits, keep-alive, graceful shutdown, and `curl` verification). For deeper database pool starvation, `spawn_blocking`, and async cache race patterns, read our companion Rust Axum + Tokio + SQLx production guide.

**Why do Axum servers return random `502` errors behind Caddy or Nginx?**
Usually because `hyper`'s default 30-second `header_read_timeout` closes idle keep-alive sockets before the reverse proxy's upstream keepalive timer expires. Set your proxy's upstream keepalive below Axum/`hyper`'s idle timeout.
