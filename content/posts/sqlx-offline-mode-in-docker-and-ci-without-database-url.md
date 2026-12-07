+++
title = "SQLx offline mode (.sqlx/) in Docker & CI without a live DATABASE_URL"
description = "Fix SQLx compile-time 'DATABASE_URL must be set' errors in Docker & CI: cargo sqlx prepare --workspace, GitHub Actions --check, custom types, and traps."
date = 2026-12-05T12:15:00-05:00
updated = 2026-12-05

[taxonomies]
tags = ["rust", "postgres", "architecture", "reliability"]

[extra]
seo_title = "SQLx Offline Mode in Docker & CI: Fix DATABASE_URL Error"
kind = "guide"
related = ["small-fast-docker-builds-for-rust-axum-cargo-chef", "passing-sqlx-transaction-across-rust-service-layers", "isolating-postgresql-for-ai-coding-agents"]

[[extra.faqs]]
q = "Why does cargo build fail inside Docker when using sqlx::query! macros?"
a = "sqlx::query! and query_as! connect to a live PostgreSQL database at compile time to verify SQL syntax, table columns, and Rust types. Inside a Docker build container there is no running Postgres database, so the macro fails with 'error: set DATABASE_URL to use query macros online, or run cargo sqlx prepare'."

[[extra.faqs]]
q = "How do you enable SQLx offline mode in Docker builds?"
a = "Run cargo sqlx prepare --workspace -- --all-targets against your local migrated database, commit the generated .sqlx/ directory to git, ensure .dockerignore does not exclude .sqlx/, and set ENV SQLX_OFFLINE=true before running cargo build --release."

[[extra.faqs]]
q = "What is the difference between sqlx-data.json and the .sqlx/ directory?"
a = "sqlx 0.6 stored offline query metadata in a single sqlx-data.json file, which caused constant git merge conflicts across branches. Since sqlx 0.7+, cargo sqlx prepare writes one small JSON file per query inside .sqlx/, eliminating merge conflicts."

[[extra.faqs]]
q = "How do you make sure committed .sqlx/ metadata never drifts from real SQL migrations?"
a = "Add a CI step that boots a temporary Postgres container, runs sqlx migrate run, and executes cargo sqlx prepare --workspace --check -- --all-targets. CI fails immediately if any query macro does not match the committed .sqlx/ cache or actual schema."
+++

Compile-time SQL verification (`sqlx::query!` and `sqlx::query_as!`) is one of the strongest productivity advantages in Rust backend engineering: rename a PostgreSQL column or tighten `NOT NULL` in a migration, and `cargo check` immediately refuses to compile every stale query across your entire workspace before a single test runs.

Then you write your first `Dockerfile`, run `docker build .`, and hit this exact wall:

```text
error: set `DATABASE_URL` to use query macros online, or run `cargo sqlx prepare` to update the query cache
```

Letting `docker build` connect out to a live database is slow, non-reproducible, and a security hazard. **SQLx offline mode (`.sqlx/`)** gives you full compile-time SQL type safety inside air-gapped Docker builds with zero database connection—while one 30-second GitHub Actions CI job proves the committed `.sqlx/` cache still matches real PostgreSQL migrations on every pull request.

## How SQLx offline mode works under the hood

When `cargo sqlx prepare` runs against your migrated local Postgres database, `sqlx` executes PostgreSQL's `PREPARE` protocol (without running the query or touching rows!) for every `query!` / `query_as!` / `query_scalar!` macro in your workspace. It hashes each query and saves the inferred input parameter types and output column nullability into `.sqlx/query-<sha256>.json`.

At compile time when `SQLX_OFFLINE=true` is set (or when `DATABASE_URL` is absent and `.sqlx/` exists), the `sqlx` proc-macro reads `.sqlx/query-<sha256>.json` off disk instead of opening a TCP socket to Postgres.

Since `sqlx` 0.7+, the per-query `.sqlx/` folder completely replaced the legacy monolithic `sqlx-data.json` file—ending constant Git merge conflicts when two branches touch different queries.

## Step 1: Install `sqlx-cli` and generate `.sqlx/` for a multi-crate workspace

Install `sqlx-cli` matching your database driver (skip unused drivers so installation is fast):

```bash
cargo install sqlx-cli --no-default-features --features rustls,postgres
```

Boot a clean disposable local Postgres container (see our [Docker Compose + Postgres setup](@/posts/docker-compose-guide-and-postgres-docker-setup.md) or [isolated agent Postgres setup](@/posts/isolating-postgresql-for-ai-coding-agents.md)), apply all migrations, and prepare the entire workspace **including integration tests and feature flags**:

```bash
export DATABASE_URL="postgres://app:devpass@127.0.0.1:5432/app"

# 1. Start from a clean migrated schema
sqlx database create
sqlx migrate run

# 2. Generate .sqlx/ across ALL workspace crates, tests, and bins
cargo sqlx prepare --workspace -- --all-targets

# 3. Prove offline compilation works locally right now (unset DATABASE_URL!)
env -u DATABASE_URL SQLX_OFFLINE=true cargo check --workspace --all-targets
```

Commit the entire `.sqlx/` directory to git. Notice step 3 (`env -u DATABASE_URL SQLX_OFFLINE=true`): if you have a `.env` file sitting in your workspace root, `sqlx` reads `DATABASE_URL` from `.env` automatically and silently compiles *online*, hiding missing `.sqlx/` files until Docker fails! Explicitly setting `SQLX_OFFLINE=true` catches missing entries locally in 2 seconds.

## Step 2: Wire `.sqlx/` cleanly into Docker (`cargo-chef` + `.dockerignore`)

Two Docker mistakes break offline builds even when `.sqlx/` is committed:
1. Putting `.*` in `.dockerignore` silently strips `.sqlx/` before Docker copies files! Always add `!.sqlx` right below any dotfile ignore rule.
2. Forgetting `ENV SQLX_OFFLINE=true` in the builder stage.

```dockerfile
FROM lukemathwalker/cargo-chef:latest-rust-1.85-bookworm AS builder
WORKDIR /app

COPY --from=planner /app/recipe.json recipe.json
RUN cargo chef cook --release --locked --recipe-path recipe.json

# Copies Cargo workspace crates AND committed .sqlx/ cache
COPY . .
ENV SQLX_OFFLINE=true
RUN cargo build --release --locked --bin my-server
```

*(For the complete multi-stage `distroless` + BuildKit GHA cache `Dockerfile`, see [small, fast Docker builds for Rust Axum](@/posts/small-fast-docker-builds-for-rust-axum-cargo-chef.md).)*

## Step 3: Complete GitHub Actions CI job to stop `.sqlx/` drift

Committed query metadata only stays trustworthy if CI refuses to merge stale `.sqlx/` files. Add this standalone job so an unrelated lint error never hides schema drift:

```yaml
jobs:
  sqlx-check:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:17.2-alpine
        env:
          POSTGRES_USER: ci
          POSTGRES_PASSWORD: ci_password
          POSTGRES_DB: ci_db
        ports:
          - 5432:5432
        options: >-
          --health-cmd "pg_isready -U ci -d ci_db"
          --health-interval 5s
          --health-timeout 3s
          --health-retries 10
    steps:
      - uses: actions/checkout@v4
      - uses: dtolnay/rust-toolchain@stable
      - uses: taiki-e/install-action@sqlx-cli

      - name: Apply migrations and verify .sqlx/ offline cache matches schema
        env:
          DATABASE_URL: postgres://ci:ci_password@127.0.0.1:5432/ci_db
        run: |
          sqlx migrate run
          cargo sqlx prepare --workspace --check -- --all-targets

      - name: Prove workspace compiles 100% offline without DATABASE_URL
        env:
          SQLX_OFFLINE: "true"
        run: cargo check --workspace --all-targets --locked
```

`cargo sqlx prepare --workspace --check` fails immediately if:
- Any SQL query doesn't match the real migrated PostgreSQL schema.
- Someone edited a query in Rust without running `cargo sqlx prepare`.
- Stale, orphaned `.sqlx/query-*.json` files were left behind after deleting a query.

## Five real SQLx offline traps (and exact fixes)

| Symptom / Error | Root cause | Exact fix |
|---|---|---|
| **Offline passes `cargo build`, fails `cargo test`** | `cargo sqlx prepare` skipped integration tests by default | Always run `cargo sqlx prepare --workspace -- --all-targets` |
| **`no cached data for this query` only inside Docker** | `.dockerignore` matched `.sqlx` via `.*`, or query formatting differed | Add `!.sqlx` in `.dockerignore` and verify `docker build` sees `.sqlx/` |
| **Custom PostgreSQL `ENUM` fails type check** | `sqlx` needs an explicit type override on enum columns in `query_as!` | Alias the column with `"status AS \"status: EntryStatus\""` in SQL and derive `sqlx::Type` |
| **`LEFT JOIN` columns inferred as non-null or wrong nullability** | Postgres doesn't always report nullability across complex joins/CTEs | Use SQLx's explicit column nullability overrides (`"author_name?"` for `Option<String>`, `"count!"` for non-null `i64`) |
| **Dynamic search filters (`WHERE` built at runtime)** | Compile-time `query!` macros require static SQL text | Use runtime **`sqlx::QueryBuilder`** for dynamic filters and cover them with real `#[sqlx::test]` Postgres tests |

## Handling custom PostgreSQL `ENUM`s and `LEFT JOIN` nullability cleanly

```rust
#[derive(Debug, sqlx::Type)]
#[sqlx(type_name = "entry_status", rename_all = "snake_case")]
pub enum EntryStatus {
    Draft,
    Published,
    Archived,
}

let row = sqlx::query!(
    r#"
    SELECT
        e.id,
        e.status AS "status: EntryStatus",
        u.display_name AS "author_name?"
    FROM entries e
    LEFT JOIN users u ON u.id = e.author_id
    WHERE e.id = $1
    "#,
    entry_id,
)
.fetch_optional(&mut *conn)
.await?;
```

Notice how cleanly that composes with passing `&mut PgConnection` across service layers ([passing `sqlx::Transaction` without `Acquire` lifetimes](@/posts/passing-sqlx-transaction-across-rust-service-layers.md)) and mapping `sqlx::Error` to clean HTTP JSON ([Axum `IntoResponse` & PostgreSQL SQLSTATE map](@/posts/axum-intoresponse-error-handling-mapping-sqlx-postgres-errors.md)).

## One-command local refresh script (`scripts/prepare-sqlx.sh`)

Put the exact refresh + offline smoke check in a tracked script so every developer and coding agent runs the same flags:

```bash
#!/usr/bin/env bash
set -euo pipefail

: "${DATABASE_URL:?Set DATABASE_URL to your local migrated Postgres database}"
sqlx migrate run
cargo sqlx prepare --workspace -- --all-targets
env -u DATABASE_URL SQLX_OFFLINE=true cargo check --workspace --all-targets
echo "Updated .sqlx/ and verified 100% offline workspace compilation."
```

## Frequently asked questions

**Why does `cargo build` fail inside Docker when using `sqlx::query!` macros?**
`sqlx::query!` and `query_as!` connect to a live PostgreSQL database at compile time to verify SQL syntax, table columns, and Rust types. Inside a Docker build container there is no running Postgres database, so the macro fails with `set DATABASE_URL to use query macros online, or run cargo sqlx prepare`.

**How do you enable SQLx offline mode in Docker builds?**
Run `cargo sqlx prepare --workspace -- --all-targets` against your local migrated database, commit the generated `.sqlx/` directory to git, ensure `.dockerignore` does not exclude `.sqlx/`, and set `ENV SQLX_OFFLINE=true` before running `cargo build --release`.

**What is the difference between `sqlx-data.json` and the `.sqlx/` directory?**
`sqlx` 0.6 stored offline query metadata in a single `sqlx-data.json` file, which caused constant git merge conflicts across branches. Since `sqlx` 0.7+, `cargo sqlx prepare` writes one small JSON file per query inside `.sqlx/`, eliminating merge conflicts.

**How do you make sure committed `.sqlx/` metadata never drifts from real SQL migrations?**
Add a CI step that boots a temporary Postgres container, runs `sqlx migrate run`, and executes `cargo sqlx prepare --workspace --check -- --all-targets`. CI fails immediately if any query macro does not match the committed `.sqlx/` cache or actual schema.
