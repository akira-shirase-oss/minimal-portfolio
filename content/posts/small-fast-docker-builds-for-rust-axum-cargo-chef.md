+++
title = "Small, fast Docker builds for Rust Axum: cargo-chef, distroless, and caching"
description = "Shrink Rust Axum Docker images from 1.5 GB to ~25 MB and cut CI rebuild times with cargo-chef, BuildKit GHA cache, distroless runtime, and security checks."
date = 2026-12-05T12:20:00-05:00
updated = 2026-12-05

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

The first `Dockerfile` almost every Rust developer writes looks clean—five lines starting with `FROM rust:1.85`—and fails in three painful ways the moment you ship a real Axum service:

1. **Every 1-line edit in `src/handlers.rs` recompiles Tokio, Axum, SQLx, and 300 crates from scratch** for 4–6 minutes.
2. **The final container image weighs 1.5+ GB** and ships `rustc`, `cargo`, `curl`, `apt`, and a root shell into production.
3. **CI runners start cold on every pull request**, throwing away Docker's local layer cache unless you wire BuildKit cache mounts and registry/GHA caching.

With **`cargo-chef`**, **BuildKit cache mounts**, **`rustls`**, and a **`distroless/cc-debian12:nonroot`** runtime stage, incremental source rebuilds drop to ~20–30 seconds and final production images shrink to ~25–35 MB with zero shell and zero compiler toolchain.

## Copy-ready production `Dockerfile` (`cargo-chef` + BuildKit + `distroless`)

```dockerfile
# syntax=docker/dockerfile:1.7

# Stage 1: Pin exact Rust + cargo-chef base
FROM lukemathwalker/cargo-chef:latest-rust-1.85-bookworm AS chef
WORKDIR /app

# Stage 2: Compute dependency recipe (only invalidates when Cargo.toml/Cargo.lock change)
FROM chef AS planner
COPY . .
RUN cargo chef prepare --recipe-path recipe.json

# Stage 3: Compile & cache third-party dependencies, then compile our workspace binary
FROM chef AS builder
COPY --from=planner /app/recipe.json recipe.json

# BuildKit cache mounts keep cargo registry + git downloads warm across rebuilds
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    cargo chef cook --release --locked --recipe-path recipe.json

COPY . .
# Enable SQLx offline mode so docker build never needs a live Postgres DB
ENV SQLX_OFFLINE=true
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    cargo build --release --locked --bin my-server

# Stage 4: Minimal non-root runtime (~25-35 MB total, includes CA certs, no shell)
FROM gcr.io/distroless/cc-debian12:nonroot AS runtime
WORKDIR /app
COPY --from=builder /app/target/release/my-server /app/my-server

EXPOSE 8080
ENTRYPOINT ["/app/my-server"]
```

### Required `.dockerignore` (don't accidentally hide `.sqlx/`!)

Never let Docker upload a 4 GB local `target/` folder into the build context—and be careful not to write `.*` without re-including `.sqlx` if you use [SQLx offline mode](@/posts/sqlx-offline-mode-in-docker-and-ci-without-database-url.md):

```text
target/
.git/
.github/
.env
.env.*
*.log
docs/
# Keep .sqlx/ so SQLX_OFFLINE=true compiles cleanly inside Docker!
!.sqlx
```

### Release profile tuning in `Cargo.toml`

Stripping debug symbols alone cuts typical Axum release binaries by 40–60% with zero runtime cost:

```toml
[profile.release]
lto = "thin"
codegen-units = 1
strip = "symbols"
panic = "abort"
```

*(Note: `lto = "thin"` gives nearly all of `lto = "fat"`'s binary-size and speed gains in a fraction of the compile time.)*

## Runtime base image comparison: `distroless` vs. `debian-slim` vs. Alpine (`musl`)

| Runtime image | Typical size (with Axum binary) | Shell inside container? | Multi-threaded Tokio speed | Best for |
|---|---|---|---|---|
| **`gcr.io/distroless/cc-debian12:nonroot`** *(recommended)* | ~25–35 MB | **No** (minimal attack surface) | Fast (`glibc`) | Production APIs & SaaS services |
| **`debian:bookworm-slim`** (with explicit `USER`) | ~85–100 MB | Yes | Fast (`glibc`) | Services that need runtime helper tools or `exec` shell debugging |
| **`alpine` / `scratch` (`musl` static build)** | ~12–20 MB | Optional / No | **Caution:** default `musl` malloc contends heavily across Tokio threads! | Tiny static CLIs or services explicitly using `tikv-jemallocator` |

### Why `musl` surprises multi-threaded Rust Tokio services under load

Developers often switch to `x86_64-unknown-linux-musl` chasing a 15 MB image and then wonder why p99 latency under high concurrency looks 3× worse than Debian. `musl`'s default allocator serializes allocations on a global lock that contends heavily across Tokio worker threads.

If you truly need static `musl` images on `scratch` or Alpine, swap the global allocator explicitly:

```rust
#[cfg(target_env = "musl")]
#[global_allocator]
static GLOBAL: tikv_jemallocator::Jemalloc = tikv_jemallocator::Jemalloc;
```

Otherwise, **`glibc` + `gcr.io/distroless/cc-debian12:nonroot`** is faster out of the box, ships up-to-date Mozilla CA certificates, runs non-root (`uid 65532`), and stays ~30 MB. Because `distroless` omits `curl` and `sh`, add a tiny `my-server healthcheck` subcommand in Rust (one loopback `GET /healthz` returning exit `0` or `1`) if you need a Docker `HEALTHCHECK` without reintroducing a shell.

### Prefer `rustls` over native OpenSSL (`libssl`)

Configure `reqwest` (`default-features = false, features = ["rustls-tls", "json"]`) and `sqlx` (`tls-rustls`) so your Rust binary never dynamically links against host `libssl.so.3` versions that break across Debian/Ubuntu base image upgrades. Avoiding `openssl-sys` also removes `pkg-config`, `libssl-dev`, and Perl from your Docker build stage—cutting cold dependency compilation time noticeably.

### Multi-architecture builds (`linux/amd64` + `linux/arm64`)

If you develop on an Apple Silicon Mac (`arm64`) and deploy to an x86_64 Linux VPS (`amd64`), avoid slow QEMU emulation of `rustc` inside Docker (`cargo build` under QEMU can take 30+ minutes!). Either build natively on a GitHub Actions `ubuntu-latest` x86 runner, or cross-compile cleanly with `cargo-zigbuild` before copying the pre-built binary into the final `distroless` stage:

```bash
# Build native amd64 Linux image on CI without QEMU slowdowns
docker buildx build --platform linux/amd64 -t ghcr.io/org/my-server:v0.1.0 --push .
```

## Wiring fast BuildKit caching in GitHub Actions CI

Without remote cache export, `cargo-chef` starts cold on every GitHub Actions runner. Pair `docker/build-push-action` with GitHub Actions cache (`type=gha`) so dependency layers stay warm across PRs:

```yaml
- name: Set up Docker Buildx
  uses: docker/setup-buildx-action@v3

- name: Build production image with cached cargo-chef layers
  uses: docker/build-push-action@v6
  with:
    context: .
    push: false
    load: true
    tags: my-server:ci
    cache-from: type=gha
    cache-to: type=gha,mode=max
```

*(Note: `mode=max` is essential—without it, BuildKit only caches the tiny final `distroless` stage and throws away the intermediate `cargo chef cook` builder layers!)*

## Verify your built container before shipping

Add these four concrete assertions to CI (see our full [Docker security best practices](@/posts/docker-security-best-practices-production.md) checklist and [Docker Compose + Postgres production setup](@/posts/docker-compose-guide-and-postgres-docker-setup.md)):

```bash
{% raw %}# 1. Confirm container runs as non-root (distroless nonroot = 65532)
docker inspect --format '{{.Config.User}}' my-server:ci

# 2. Confirm image stays lean (< 60 MB budget)
docker image ls my-server:ci --format '{{.Size}}'

# 3. Confirm read-only rootfs + dropped capabilities boot cleanly
docker run --rm --read-only --cap-drop ALL --security-opt no-new-privileges \
  -p 127.0.0.1:8080:8080 --name smoke-test -d my-server:ci
sleep 1
curl -fsS http://127.0.0.1:8080/healthz
docker stop smoke-test

# 4. Scan final image for OS/binary CVEs (Trivy)
trivy image --severity HIGH,CRITICAL --exit-code 1 my-server:ci{% endraw %}
```

*(Note: if you deploy directly onto a single Linux VPS as we do for [Colophon CMS](@/colophon/_index.md) and [Durable Runner](@/durable-runner/_index.md), shipping the stripped Rust binary directly under a hardened [systemd unit file](@/posts/bulletproof-systemd-unit-files-for-web-services.md) removes Docker runtime overhead completely—keep containers for CI, local Postgres, and multi-host deployments.)*

## Frequently asked questions

**Why are naive Rust Docker builds so slow and huge?**
A naive `Dockerfile` runs `COPY . .` followed by `cargo build --release` inside `FROM rust:latest`. Every one-line source edit invalidates Docker's cache and recompiles 300 crates from scratch—and shipping the `rust:latest` image leaves a 1.5 GB compiler toolchain in production.

**How does `cargo-chef` speed up Rust Docker builds?**
`cargo-chef` splits compilation into two cached Docker layers: it generates a `recipe.json` from your `Cargo.toml` and `Cargo.lock`, compiles all third-party dependencies once in a cached layer, and only recompiles your own crates when source files change.

**Should I use `distroless`, `debian-slim`, or Alpine (`musl`) for a Rust Axum container?**
Use `gcr.io/distroless/cc-debian12:nonroot` (or `debian:bookworm-slim` with a non-root user) by default. `glibc` binaries avoid `musl`'s slower default allocator under multi-threaded Tokio workloads and include up-to-date CA certificates for TLS.

**Why does HTTPS / `reqwest` fail inside a minimal `scratch` or `distroless` Rust container?**
Minimal images often omit root CA certificates or OpenSSL shared libraries. Use `rustls` (pure Rust TLS, zero OpenSSL dependency) in `reqwest` and `sqlx`, and run on `distroless/cc-debian12` which ships Mozilla CA certificates cleanly.
