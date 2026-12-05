+++
title = "Small, fast Docker builds for Rust Axum: cargo-chef, distroless, and caching"
description = "Shrink Rust Axum Docker images from 1.5 GB to ~25 MB and cut rebuild times with cargo-chef dependency caching, distroless runtime, and security checks."
date = 2026-12-05T12:20:00-05:00

[taxonomies]
tags = ["rust", "architecture", "security", "reliability"]

[extra]
kind = "guide"
seo_title = "Fast, Small Rust Axum Docker Builds With cargo-chef"
related = ["docker-security-best-practices-production", "sqlx-offline-mode-in-docker-and-ci-without-database-url", "docker-compose-guide-and-postgres-docker-setup"]

[[extra.faqs]]
q = "Why are naive Rust Docker builds so slow and huge?"
a = "A naive Dockerfile runs COPY . . followed by cargo build --release inside FROM rust:latest. Every one-line source edit invalidates Docker's cache and recompiles 300 crates from scratch—and shipping the rust:latest image leaves a 1.5 GB compiler toolchain in production."

[[extra.faqs]]
q = "How does cargo-chef speed up Rust Docker builds?"
a = "cargo-chef splits compilation into two cached Docker layers: it generates a recipe.json from your Cargo.toml and Cargo.lock, compiles all third-party dependencies once in a cached layer, and only recompiles your own crates when source files change."

[[extra.faqs]]
q = "Should I use distroless, debian-slim, or Alpine (musl) for a Rust Axum container?"
a = "Use gcr.io/distroless/cc-debian12:nonroot (or debian:bookworm-slim with a non-root user) by default. glibc binaries avoid musl's slower default allocator under multi-threaded Tokio workloads and include up-to-date CA certificates for TLS."

[[extra.faqs]]
q = "Why does HTTPS / reqwest fail inside a minimal scratch or distroless Rust container?"
a = "Minimal images often omit root CA certificates or OpenSSL shared libraries. Use rustls (pure Rust TLS, zero OpenSSL dependency) in reqwest and sqlx, and run on distroless/cc-debian12 which ships Mozilla CA certificates cleanly."
+++

The first `Dockerfile` almost every Rust developer writes looks clean—five lines starting with `FROM rust:1.85`—and fails in two painful ways:

1. **Every 1-line edit recompiles Tokio, Axum, SQLx, and 300 dependencies** for 4 minutes.
2. **The final container image weighs 1.5+ GB** and ships `rustc`, `cargo`, `curl`, and a shell inside production.

With **`cargo-chef`**, **`rustls`**, and a **distroless non-root runtime stage**, you get ~20–30 second incremental rebuilds and a ~25–35 MB hardened production image with zero shell and zero compiler toolchain.

## Copy-ready production `Dockerfile` (`cargo-chef` + `distroless`)

```dockerfile
# Stage 1: Prepare cargo-chef base
FROM lukemathwalker/cargo-chef:latest-rust-1.85-bookworm AS chef
WORKDIR /app

# Stage 2: Compute dependency recipe (changes only when Cargo.toml/Cargo.lock change)
FROM chef AS planner
COPY . .
RUN cargo chef prepare --recipe-path recipe.json

# Stage 3: Build & cache all third-party crates, then compile our binary
FROM chef AS builder
COPY --from=planner /app/recipe.json recipe.json
RUN cargo chef cook --release --locked --recipe-path recipe.json

COPY . .
# Enable SQLx offline mode so docker build never needs a live Postgres DB
ENV SQLX_OFFLINE=true
RUN cargo build --release --locked --bin my-server

# Stage 4: Minimal non-root runtime (~25-35 MB total, includes CA certs, no shell)
FROM gcr.io/distroless/cc-debian12:nonroot AS runtime
WORKDIR /app
COPY --from=builder /app/target/release/my-server /app/my-server

EXPOSE 8080
ENTRYPOINT ["/app/my-server"]
```

Pair it with a tight `.dockerignore` (do **not** ignore `.sqlx` if you use [SQLx offline mode](@/posts/sqlx-offline-mode-in-docker-and-ci-without-database-url.md)!):

```text
target/
.git/
.env
*.log
```

And strip debug symbols in `Cargo.toml` for smaller release binaries:

```toml
[profile.release]
lto = "thin"
codegen-units = 1
strip = "symbols"
```

## Runtime base image comparison: `distroless` vs. `debian-slim` vs. `alpine` (musl)

| Runtime image | Typical size (with Axum binary) | Shell inside container? | Multi-threaded allocator speed | Best for |
|---|---|---|---|---|
| **`gcr.io/distroless/cc-debian12:nonroot`** *(recommended)* | ~25–35 MB | **No** (smaller attack surface) | Fast (`glibc`) | Production APIs & microservices |
| **`debian:bookworm-slim`** (with explicit `USER`) | ~85–100 MB | Yes | Fast (`glibc`) | Services that need a runtime CLI helper or easy `exec` debugging |
| **`alpine` / `scratch` (`musl` static build)** | ~12–20 MB | Optional / No | **Watch out:** default `musl` malloc contends heavily under multi-threaded Tokio unless you swap in `jemalloc` or `mimalloc`! | Ultra-tiny static CLI binaries or containers using `tikv-jemallocator` |

### Why `musl` surprises Rust Tokio services under load

Many developers switch to `x86_64-unknown-linux-musl` chasing a 12 MB image, then wonder why p99 latency under high concurrency looks 3× worse than on Debian. `musl`'s default allocator uses a global lock that contends heavily across Tokio worker threads. If you truly want static `musl` binaries, pair them with `tikv-jemallocator` or `mimalloc`—otherwise `glibc` + `distroless/cc-debian12:nonroot` is faster, simpler, and already tiny.

## Two TLS & security checks before shipping

1. **Prefer `rustls` over native `openssl`:** Configure `sqlx` (`tls-rustls`) and `reqwest` (`rustls-tls`) so your binary has zero `libssl.so` version mismatches across Debian/Alpine upgrades.
2. **Verify your built image automatically in CI** (see our full [Docker security best practices](@/posts/docker-security-best-practices-production.md) checklist):

```bash
{% raw %}# Confirm image runs non-root and stays under budget
docker inspect --format '{{.Config.User}}' my-server:latest
docker image ls my-server:latest --format '{{.Size}}'{% endraw %}
```

*(Note: if you deploy directly on a single Linux VPS with `systemd` + Caddy as we do for [Colophon CMS](@/colophon/_index.md) and [Durable Runner](@/durable-runner/_index.md), you can also ship the stripped Rust binary straight under a hardened [systemd unit file](@/posts/bulletproof-systemd-unit-files-for-web-services.md) with zero Docker daemon overhead at all.)*

## Frequently asked questions

**Why are naive Rust Docker builds so slow and huge?**
A naive Dockerfile runs `COPY . .` followed by `cargo build --release` inside `FROM rust:latest`. Every one-line source edit invalidates Docker's cache and recompiles 300 crates from scratch—and shipping the `rust:latest` image leaves a 1.5 GB compiler toolchain in production.

**How does `cargo-chef` speed up Rust Docker builds?**
`cargo-chef` splits compilation into two cached Docker layers: it generates a `recipe.json` from your `Cargo.toml` and `Cargo.lock`, compiles all third-party dependencies once in a cached layer, and only recompiles your own crates when source files change.

**Should I use `distroless`, `debian-slim`, or Alpine (`musl`) for a Rust Axum container?**
Use `gcr.io/distroless/cc-debian12:nonroot` (or `debian:bookworm-slim` with a non-root user) by default. `glibc` binaries avoid `musl`'s slower default allocator under multi-threaded Tokio workloads and include up-to-date CA certificates for TLS.

**Why does HTTPS / `reqwest` fail inside a minimal `scratch` or `distroless` Rust container?**
Minimal images often omit root CA certificates or OpenSSL shared libraries. Use `rustls` (pure Rust TLS, zero OpenSSL dependency) in `reqwest` and `sqlx`, and run on `distroless/cc-debian12` which ships Mozilla CA certificates cleanly.
