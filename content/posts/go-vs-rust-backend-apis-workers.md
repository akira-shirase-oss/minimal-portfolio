+++
title = "Go vs Rust for backend APIs and background workers"
description = "Go vs Rust for production backend APIs and workers: side-by-side HTTP handler & error code, tail latency, memory on small VPS hosts, and honest trade-offs."
date = 2026-11-23T13:30:00-05:00
updated = 2026-12-05

[taxonomies]
tags = ["rust", "architecture", "reliability"]

[extra]
kind = "guide"
related = ["rust-axum-tokio-sqlx-production-guide", "rust-vs-python-backend-and-ai-harnesses", "load-testing-rust-axum-1m-requests-k6"]

[[extra.faqs]]
q = "Should I choose Go or Rust for a new backend API in 2026?"
a = "Choose Go when fast compile times, quick onboarding, and simple concurrency matter most for standard CRUD microservices. Choose Rust when predictable p99 tail latency (zero GC pauses), strict compile-time SQL/domain safety, and minimal memory footprint on small VPS hosts matter."

[[extra.faqs]]
q = "Is Rust slower to develop than Go for web backends?"
a = "Initial ramp-up and compile times are slower in Rust, but once your Axum + SQLx error handling and repository patterns are in place, compile-time checks eliminate entire classes of nil-pointer, race-condition, and schema-drift bugs."

[[extra.faqs]]
q = "Does Rust use less RAM than Go in production?"
a = "Usually yes—especially on small 1–2 GB VPS instances hosting multiple services, because Rust has no garbage collector heap overhead."

[[extra.faqs]]
q = "Does Rust eliminate concurrency bugs completely compared to Go?"
a = "Rust eliminates data races at compile time (Send/Sync), which Go only detects at runtime via -race. However, async Rust still has logic-level concurrency bugs—like blocking Tokio worker threads, deadlocks, and stale cache writes across .await points."
+++

**Choose Go when your top priorities are fast team onboarding, 2-second compile times, and straightforward CRUD/RPC services where small GC pauses and slightly higher RAM don't hurt you.** **Choose Rust when you want strict compile-time invariants (newtype tenant scoping, exhaustive error handling, zero data races, compile-time SQL verification), flat `p99` tail latency, and tiny memory footprints on small VPS hosts.**

Every backend service in this workspace—[Colophon CMS](@/colophon/_index.md), [Service Monitor](@/service-monitor/_index.md), [Durable Runner](@/durable-runner/_index.md), [Payment Sandbox](@/payment-sandbox/_index.md), [jsrt](@/js-runtime/_index.md), and [MiniBTC](@/minibtc/_index.md)—is written in Rust (Tokio + Axum). That does **not** mean Rust automatically beats Go for every team. Here is the honest engineering comparison, with side-by-side code showing where each language shines and where each bites.

## Go vs. Rust for backend services at a glance

| Dimension | Go (`net/http` + `pgx`) | Rust (`axum` + `tokio` + `sqlx`) |
|---|---|---|
| **Clean & incremental compile time** | **1–3 seconds** (unmatched iteration speed) | Slower clean builds; fast incremental once split into workspace crates + `cargo-chef` |
| **Memory & tail latency (`p99`)** | Sub-ms GC pauses; needs extra heap headroom (2× live set) | **Zero GC pauses**; minimal RSS (~15–40 MB per service on a shared 2 GB VPS) |
| **Concurrency safety** | Goroutines + channels (very readable; data races caught only at runtime via `-race`) | `async`/Tokio (steeper learning curve; **data races rejected at compile time**) |
| **Null & error handling** | `if err != nil` + nullable pointers (easy to forget a zero-value field or hit `nil` dereference) | `Option<T>` + `Result<T, E>` + exhaustive `match` (compiler forces handling every branch) |
| **Database query safety** | `pgx` / `sqlc` (external codegen step) | `sqlx::query!` verifies SQL syntax, columns, and nullability at compile time |
| **Standard library breadth** | Batteries included (`net/http`, `crypto/tls`, `encoding/json`) | Lean stdlib; pick well-established crates (`axum`, `reqwest`, `serde`, `tracing`) |
| **New-engineer ramp-up** | **Days** for any backend developer | **Weeks** to become fluent with lifetimes, `Send`, and async traits |

## Side-by-side: tenant-scoped HTTP handler + error mapping

Look at the practical difference on a real multi-tenant API endpoint—passing a tenant ID safely and handling a missing row vs. a server failure:

### Go (`net/http` + `pgx`)

```go
func (h *Handler) GetEntry(w http.ResponseWriter, r *http.Request) {
    ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
    defer cancel()

    tenantID := r.Context().Value(tenantKey).(uuid.UUID) // runtime type assertion!
    entryID, err := uuid.Parse(r.PathValue("id"))
    if err != nil {
        writeJSON(w, http.StatusBadRequest, map[string]string{"code": "invalid_id"})
        return
    }

    var title string
    err = h.pool.QueryRow(ctx,
        "SELECT title FROM entries WHERE tenant_id = $1 AND id = $2",
        tenantID, entryID,
    ).Scan(&title)
    if errors.Is(err, pgx.ErrNoRows) {
        writeJSON(w, http.StatusNotFound, map[string]string{"code": "not_found"})
        return
    }
    if err != nil {
        slog.Error("query failed", "err", err)
        writeJSON(w, http.StatusInternalServerError, map[string]string{"code": "internal_error"})
        return
    }
    writeJSON(w, http.StatusOK, map[string]string{"title": title})
}
```

### Rust (`axum` + `sqlx` + distinct `TenantId` / `EntryId` newtypes)

```rust
pub struct TenantId(Uuid);
pub struct EntryId(Uuid);

pub async fn get_entry(
    State(pool): State<PgPool>,
    tenant: AuthenticatedTenant, // compile-time extractor — impossible to forge or panic on cast
    Path(entry_id): Path<EntryId>,
) -> Result<Json<EntrySummary>, AppError> {
    let row = sqlx::query_as!(
        EntrySummary,
        "SELECT id, title FROM entries WHERE tenant_id = $1 AND id = $2",
        tenant.id.0,
        entry_id.0,
    )
    .fetch_one(&pool)
    .await?; // RowNotFound -> 404, PoolTimedOut -> 503, DB errors -> sanitized JSON automatically!

    Ok(Json(row))
}
```

Look closely at two subtle wins in the Rust version:
1. **Swapping `tenant_id` and `entry_id` is a compile error** when wrapped in distinct newtypes (`TenantId` vs. `EntryId`), whereas two bare `uuid.UUID` values in Go happily compile in reverse order.
2. **Every database error maps cleanly in one `From<sqlx::Error> for AppError` implementation** (copy our full [Axum `IntoResponse` & SQLSTATE reference](@/posts/axum-intoresponse-error-handling-mapping-sqlx-postgres-errors.md)), while Go requires repeating explicit `if err != nil` branches (which makes control flow super obvious to read, at the cost of extra lines).

## Where Rust paid off directly in our workspace

1. **Multi-service density on one shared 2 GB VPS:** Running Colophon, Durable Runner, and other Rust services side by side stays comfortable because each compiled binary sits at tens of megabytes of RSS with zero GC heap multiplier.
2. **Systems & HTTP in one language:** Embedding V8 (`deno_core` in [jsrt](@/js-runtime/_index.md)), writing a framed crash-tested file journal ([Durable Runner](@/durable-runner/_index.md)), and building a P2P blockchain node ([MiniBTC](@/minibtc/_index.md)) all share the exact same crates, error types, and tooling as our web APIs.
3. **Strict domain invariants:** In [Service Monitor](@/service-monitor/_index.md), workspace tenancy is enforced at the Rust type level so an unscoped query cannot even compile.

## Where Go still beats Rust (be honest about the cost)

- **Fast CI & Docker builds:** Go compiles a static binary in 3 seconds with zero `cargo-chef` gymnastics (in Rust, you need `cargo-chef` + BuildKit caching to keep Docker fast—see [small, fast Rust Docker builds](@/posts/small-fast-docker-builds-for-rust-axum-cargo-chef.md)).
- **Mixed-experience teams:** A new engineer can read and safely modify a Go microservice on day two.
- **No async-coloring friction:** Go goroutines look like plain synchronous code. In Rust, mixing sync blocking work into an `async fn` silently freezes Tokio worker threads unless you remember `spawn_blocking`!

And remember: **neither language protects you from architectural bugs.** Both Go and Rust services hit [idle keep-alive races](@/posts/hyper-header-read-timeout-kills-idle-keep-alive.md), [cache invalidation races across async lookups](@/posts/async-cache-await-resurrects-revoked-tokens.md), and missing database pool timeouts ([Rust Axum + Tokio + SQLx concurrency traps](@/posts/rust-axum-tokio-sqlx-production-guide.md)).

## Concurrency & graceful shutdown: goroutines vs. Tokio tasks

The day-to-day mental model differs most around background loops and cancellation:
- **In Go**, you pass `ctx context.Context` down every call, spawn goroutines with `go worker(ctx)`, and coordinate clean exit with `errgroup.Group` or `sync.WaitGroup`. Blocking I/O or CPU work inside a goroutine is handled transparently by Go's runtime scheduler (`M:N` preemption).
- **In Rust**, Tokio uses cooperative scheduling on a small pool of OS threads: every long-lived loop watches a `CancellationToken` inside `tokio::select!`, and any CPU-heavy or blocking syscall must move onto `tokio::task::spawn_blocking` behind a bounded semaphore. The upside is zero hidden allocations, deterministic `Drop` cleanup on cancellation, and compile-time `Send`/`Sync` enforcement—catching shared-memory races before the binary ever runs.

## Decision checklist

- **Choose Go** if you are scaling a team rapidly, building standard CRUD/gRPC microservices, CLIs, or DevOps glue, and want the fastest edit-compile-deploy loop in the industry.
- **Choose Rust** if predictable `p99` latency, strict compile-time domain/SQL safety, tiny memory footprint on small servers, or combining low-level systems code with HTTP APIs are core advantages of your product (also compare [Rust vs Python for backend APIs and AI harnesses](@/posts/rust-vs-python-backend-and-ai-harnesses.md)).

## Frequently asked questions

**Should I choose Go or Rust for a new backend API in 2026?**
Choose Go when fast compile times, quick onboarding, and simple concurrency matter most for standard CRUD microservices. Choose Rust when predictable `p99` tail latency (zero GC pauses), strict compile-time SQL/domain safety, and minimal memory footprint on small VPS hosts matter.

**Is Rust slower to develop than Go for web backends?**
Initial ramp-up and compile times are slower in Rust, but once your Axum + SQLx error handling and repository patterns are in place, compile-time checks eliminate entire classes of nil-pointer, race-condition, and schema-drift bugs.

**Does Rust use less RAM than Go in production?**
Usually yes—especially on small 1–2 GB VPS instances hosting multiple services, because Rust has no garbage collector heap overhead.

**Does Rust eliminate concurrency bugs completely compared to Go?**
Rust eliminates data races at compile time (`Send`/`Sync`), which Go only detects at runtime via `-race`. However, async Rust still has logic-level concurrency bugs—like blocking Tokio worker threads, deadlocks, and stale cache writes across `.await` points.
