+++
title = "SQLx offline mode (.sqlx/) in Docker & CI without a live DATABASE_URL"
description = "Fix SQLx compile-time 'DATABASE_URL must be set' errors in Docker and CI using cargo sqlx prepare --workspace, .sqlx/ cache, and drift checks."
date = 2026-12-05T12:15:00-05:00

[taxonomies]
tags = ["rust", "postgres", "architecture", "reliability"]

[extra]
kind = "guide"
seo_title = "SQLx Offline Mode (.sqlx/) in Docker & CI: Full Guide"
related = ["small-fast-docker-builds-for-rust-axum-cargo-chef", "rust-axum-tokio-sqlx-production-guide", "isolating-postgresql-for-ai-coding-agents"]

[[extra.faqs]]
q = "Why does cargo build fail inside Docker when using sqlx::query! macros?"
a = "sqlx::query! and query_as! connect to a live PostgreSQL database at compile time to verify SQL syntax, table columns, and Rust types. Inside a Docker build container there is no running Postgres database, so the macro fails with 'error: set DATABASE_URL to use query macros online, or run cargo sqlx prepare'."

[[extra.faqs]]
q = "How do you enable SQLx offline mode in Docker builds?"
a = "Run cargo sqlx prepare --workspace against your local migrated database, commit the generated .sqlx/ directory to git, copy .sqlx/ into your Docker build stage, and set ENV SQLX_OFFLINE=true before running cargo build --release."

[[extra.faqs]]
q = "What is the difference between sqlx-data.json and the .sqlx/ directory?"
a = "sqlx 0.6 stored offline query metadata in a single sqlx-data.json file, which caused constant git merge conflicts across branches. Since sqlx 0.7+, cargo sqlx prepare writes one small JSON file per query inside .sqlx/, eliminating merge conflicts."

[[extra.faqs]]
q = "How do you make sure committed .sqlx/ metadata never drifts from real SQL migrations?"
a = "Add a CI step that boots a temporary Postgres container, runs sqlx migrate run, and executes cargo sqlx prepare --workspace --check. CI fails immediately if any query macro does not match the committed .sqlx/ cache or actual schema."
+++

Compile-time SQL checking (`sqlx::query!` and `sqlx::query_as!`) is one of the best reasons to build web APIs in Rust: rename a PostgreSQL column in a migration, and `cargo check` refuses to compile every stale query before a single test even runs.

Then you write your first `Dockerfile`, run `docker build .`, and hit a wall:

```text
error: set `DATABASE_URL` to use query macros online, or run `cargo sqlx prepare` to update the query cache
```

Giving `docker build` network access to a live database is slow, fragile, and a security hazard. **SQLx offline mode (`.sqlx/`)** solves this cleanly—giving you full compile-time type safety in Docker builds with zero database connection, while CI still proves the cache matches real PostgreSQL on every push.

## Step 1: Generate the `.sqlx/` query cache locally

First install `sqlx-cli` (once per machine, matching your database driver) and run migrations against a clean local Postgres instance (see our [Docker Compose + Postgres setup](@/posts/docker-compose-guide-and-postgres-docker-setup.md)):

```bash
cargo install sqlx-cli --no-default-features --features native-tls,postgres

export DATABASE_URL="postgres://app:devpass@127.0.0.1:5432/app"
sqlx migrate run

# Single crate:
cargo sqlx prepare

# Multi-crate Cargo workspace (use --workspace and -- --all-targets to include tests!):
cargo sqlx prepare --workspace -- --all-targets
```

Since `sqlx` 0.7+, this creates a `.sqlx/` directory containing one tiny JSON file per query (replacing the old single `sqlx-data.json` file that caused constant merge conflicts). **Commit `.sqlx/` to git**—do not put it in `.gitignore`.

## Step 2: Build offline inside Docker (`SQLX_OFFLINE=true`)

Inside your `Dockerfile`, make sure `.sqlx/` is copied into the build stage (and **not** excluded by `.dockerignore`!), then set `ENV SQLX_OFFLINE=true`:

```dockerfile
FROM rust:1.85-bookworm AS builder
WORKDIR /app

# Copy manifests, source, AND the .sqlx/ offline cache
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY .sqlx ./.sqlx

ENV SQLX_OFFLINE=true
RUN cargo build --release --locked --bin my-server
```

*(For fast layer caching and tiny final images, combine this with `cargo-chef` and distroless—see our [small, fast Docker builds for Rust Axum](@/posts/small-fast-docker-builds-for-rust-axum-cargo-chef.md) guide.)*

## Step 3: Prevent `.sqlx/` drift in GitHub Actions CI

The one failure mode of offline mode is forgetting to re-run `cargo sqlx prepare` after changing a query or migration: your Docker build fails unexpectedly on release day—or worse, tests run against stale query metadata.

Add a 30-second verification job in CI against a real PostgreSQL service container:

```yaml
- name: Verify migrations and SQLx offline cache
  env:
    DATABASE_URL: postgres://postgres:postgres@127.0.0.1:5432/ci_test
  run: |
    sqlx migrate run
    cargo sqlx prepare --workspace --check -- --all-targets
```

`--check` exits non-zero if:
- Any query in Rust fails to validate against the live migrated PostgreSQL schema.
- Any query changed without updating `.sqlx/`.
- Any unused orphaned JSON files were left behind in `.sqlx/`.

## Four common SQLx offline traps (and quick fixes)

| Error / Symptom | Root cause | Fix |
|---|---|---|
| **Offline works for `cargo build`, fails on `cargo test`** | `cargo sqlx prepare` only inspected lib/bin targets, skipping integration tests | Run `cargo sqlx prepare --workspace -- --all-targets` |
| **Offline fails only inside `docker build`** | `.dockerignore` contains `.*` (which silently ignores `.sqlx/`!) | Add `!.sqlx` right below `.*` in `.dockerignore` |
| **Works locally when `DATABASE_URL` is in `.env`, fails on teammates' laptops** | `sqlx` uses live `DATABASE_URL` when present in `.env`, hiding a missing `.sqlx/` entry | Test offline locally with `SQLX_OFFLINE=true cargo check --workspace --all-targets` before opening a PR |
| **Feature-gated queries missing from `.sqlx/`** | Some `query!` calls only compile under `--all-features` | Pass `-- --all-targets --all-features` to `cargo sqlx prepare` |

## Offline mode vs. runtime `sqlx::query()` (when to skip macros)

You do not have to force *every* query through `query!`:
- Use **`query!` / `query_as!`** + `.sqlx/` for static schema queries where compile-time column/nullability verification catches real bugs immediately.
- Use runtime **`sqlx::QueryBuilder`** when building dynamic filters (optional `WHERE` predicates for search/filtering endpoints) and cover those paths with real PostgreSQL integration tests (see [isolating PostgreSQL for AI coding agents](@/posts/isolating-postgresql-for-ai-coding-agents.md)).

## Frequently asked questions

**Why does `cargo build` fail inside Docker when using `sqlx::query!` macros?**
`sqlx::query!` and `query_as!` connect to a live PostgreSQL database at compile time to verify SQL syntax, table columns, and Rust types. Inside a Docker build container there is no running Postgres database, so the macro fails with `set DATABASE_URL to use query macros online, or run cargo sqlx prepare`.

**How do you enable SQLx offline mode in Docker builds?**
Run `cargo sqlx prepare --workspace` against your local migrated database, commit the generated `.sqlx/` directory to git, copy `.sqlx/` into your Docker build stage, and set `ENV SQLX_OFFLINE=true` before running `cargo build --release`.

**What is the difference between `sqlx-data.json` and the `.sqlx/` directory?**
`sqlx` 0.6 stored offline query metadata in a single `sqlx-data.json` file, which caused constant git merge conflicts across branches. Since `sqlx` 0.7+, `cargo sqlx prepare` writes one small JSON file per query inside `.sqlx/`, eliminating merge conflicts.

**How do you make sure committed `.sqlx/` metadata never drifts from real SQL migrations?**
Add a CI step that boots a temporary Postgres container, runs `sqlx migrate run`, and executes `cargo sqlx prepare --workspace --check`. CI fails immediately if any query macro does not match the committed `.sqlx/` cache or actual schema.
