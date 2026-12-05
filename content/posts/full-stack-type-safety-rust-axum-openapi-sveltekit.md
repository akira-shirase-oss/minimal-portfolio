+++
title = "End-to-end type safety: Rust Axum (utoipa OpenAPI) to SvelteKit TypeScript"
description = "Keep a Rust Axum backend and SvelteKit TypeScript frontend strictly in sync using utoipa OpenAPI schemas, openapi-typescript, and a CI drift check."
date = 2026-12-05T12:25:00-05:00

[taxonomies]
tags = ["rust", "web", "architecture", "reliability"]

[extra]
kind = "guide"
seo_title = "Rust Axum + SvelteKit Type Safety via utoipa OpenAPI"
related = ["sveltekit-production-architecture-with-rust-api", "rust-axum-tokio-sqlx-production-guide", "axum-intoresponse-error-handling-mapping-sqlx-postgres-errors"]

[[extra.faqs]]
q = "How do you share types between a Rust Axum backend and a SvelteKit TypeScript frontend?"
a = "Annotate your Axum request/response structs and handlers with utoipa to emit an OpenAPI 3.1 JSON spec directly from Rust, generate TypeScript definitions with openapi-typescript, and consume them in SvelteKit via openapi-fetch—with a CI check that fails if the spec drifts."

[[extra.faqs]]
q = "Is OpenAPI better than tRPC when your backend is Rust?"
a = "Yes. tRPC requires a TypeScript server, whereas OpenAPI works across languages, powers your public API docs site (such as Astro Starlight API reference pages) automatically, and gives SvelteKit full compile-time TypeScript checking with zero runtime overhead."

[[extra.faqs]]
q = "How do you handle Rust Option<T>, Uuid, and DateTime<Utc> types in OpenAPI?"
a = "Enable utoipa's uuid and chrono (or time) feature flags so Uuid emits string (format: uuid) and DateTime<Utc> emits string (format: date-time). Be careful with double-optional PATCH fields—document null vs omitted explicitly."

[[extra.faqs]]
q = "How do you stop generated TypeScript API types from going stale?"
a = "Add a Rust binary or test that writes openapi.json, run npx openapi-typescript openapi.json -o ui/src/lib/api.d.ts, and verify git diff --exit-code ui/src/lib/api.d.ts in CI on every pull request."
+++

The #1 argument teams make for putting their backend in Node.js/tRPC instead of Rust is **"end-to-end type safety."** Rename a field from `slug` to `handle` in your Rust struct, forget to update a SvelteKit component, and production breaks silently with `undefined`.

You do not need a TypeScript backend to get rock-solid full-stack type safety. **OpenAPI generated directly from your Rust Axum code (`utoipa`) + `openapi-typescript` + `openapi-fetch`** gives your SvelteKit frontend autocomplete on every URL path, query param, request body, and response status—*and* generates your public API documentation from the exact same source of truth!

We use Rust + SvelteKit across all of our SaaS products ([Colophon CMS](@/colophon/_index.md), [Service Monitor](@/service-monitor/_index.md), [Durable Runner](@/durable-runner/_index.md), [Payment Sandbox](@/payment-sandbox/_index.md), and [AI Operations Layer](@/ai-operations-layer/_index.md)). Here is the clean 3-step pipeline.

## Step 1: Derive OpenAPI directly from your Rust Axum structs (`utoipa`)

Instead of hand-maintaining a YAML file that goes stale in a week, derive `ToSchema` on your real `serde` request/response structs and annotate your Axum handlers with `#[utoipa::path]`:

```rust
use axum::{extract::State, http::StatusCode, Json};
use serde::{Deserialize, Serialize};
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

#[derive(Deserialize, ToSchema)]
pub struct CreateMonitorRequest {
    pub name: String,
    pub url: String,
    pub interval_secs: u32,
}

#[derive(Serialize, ToSchema)]
pub struct MonitorResponse {
    pub id: Uuid,
    pub name: String,
    pub status: String,
}

#[utoipa::path(
    post,
    path = "/api/v1/monitors",
    request_body = CreateMonitorRequest,
    responses(
        (status = 201, description = "Monitor created", body = MonitorResponse),
        (status = 409, description = "Duplicate monitor"),
        (status = 422, description = "Validation error")
    )
)]
pub async fn create_monitor(
    State(state): State<AppState>,
    Json(req): Json<CreateMonitorRequest>,
) -> Result<(StatusCode, Json<MonitorResponse>), AppError> {
    // ...
    todo!()
}

#[derive(OpenApi)]
#[openapi(
    paths(create_monitor),
    components(schemas(CreateMonitorRequest, MonitorResponse))
)]
pub struct ApiDoc;
```

Emit the spec deterministically from a small CLI subcommand (e.g., `cargo run --bin export-openapi > openapi.json`) so you never need a running server or database just to regenerate types.

## Step 2: Generate TypeScript types & call them in SvelteKit

Generate zero-runtime `.d.ts` types directly from `openapi.json`:

```bash
npx openapi-typescript openapi.json -o ui/src/lib/api-schema.d.ts
```

Then wrap **`openapi-fetch`** (tiny ~6 KB wrapper around native `fetch`) in `ui/src/lib/client.ts`:

```typescript
import createClient from 'openapi-fetch';
import type { paths } from './api-schema';

export const api = createClient<paths>({
  baseUrl: '', // Same origin! See our SvelteKit + Rust architecture guide
  credentials: 'same-origin',
});
```

Now every SvelteKit call is **100% type-checked by `svelte-check` and `tsc`**:

```typescript
const { data, error, response } = await api.POST('/api/v1/monitors', {
  body: {
    name: 'Colophon API',
    url: 'https://colophonapp.404human.dev/healthz',
    interval_secs: 30,
  },
});

if (error) {
  // Typed against your documented 409 / 422 error responses
  console.error(response.status, error);
} else {
  // `data` is strictly typed as MonitorResponse (id, name, status)
  console.log(data.id);
}
```

Rename `interval_secs` in Rust → regenerate `openapi.json` → `npm run check` fails immediately in SvelteKit on every component still sending the old field name!

## Step 3: Lock the contract in CI (zero drift)

Generated files only protect you if CI refuses to merge stale ones. Add one fast job to GitHub Actions:

```yaml
- name: Verify OpenAPI and TypeScript client are in sync
  run: |
    cargo run --locked --bin export-openapi > openapi.json
    npx openapi-typescript openapi.json -o ui/src/lib/api-schema.d.ts
    git diff --exit-code openapi.json ui/src/lib/api-schema.d.ts
    cd ui && npm run check
```

If someone changes a Rust struct without updating the TypeScript schema—or breaks a Svelte component—CI turns red before review even starts.

## Three practical caveats to know upfront

1. **Integer sizes (`i64` / `u64`) vs. JavaScript `number`:** JavaScript `number` loses precision above `2^53 - 1`. For 64-bit IDs or large ledger balances (as in [Payment Sandbox](@/payment-sandbox/_index.md)), serialize big integers as strings or validate bounds explicitly.
2. **Keep one-origin deployment:** Pairing `openapi-fetch` with same-origin serving (Rust serving `/api/*` and SvelteKit static assets under one host) removes CORS completely—see our full [SvelteKit + Rust backend architecture guide](@/posts/sveltekit-production-architecture-with-rust-api.md).
3. **Reuse the same `openapi.json` for your docs site:** Every product docs site in our family (built with Astro Starlight) can render its API reference straight from the exact same committed `openapi.json`—zero hand-written docs drift.

## Frequently asked questions

**How do you share types between a Rust Axum backend and a SvelteKit TypeScript frontend?**
Annotate your Axum request/response structs and handlers with `utoipa` to emit an OpenAPI 3.1 JSON spec directly from Rust, generate TypeScript definitions with `openapi-typescript`, and consume them in SvelteKit via `openapi-fetch`—with a CI check that fails if the spec drifts.

**Is OpenAPI better than tRPC when your backend is Rust?**
Yes. tRPC requires a TypeScript server, whereas OpenAPI works across languages, powers your public API docs site (such as Astro Starlight API reference pages) automatically, and gives SvelteKit full compile-time TypeScript checking with zero runtime overhead.

**How do you handle Rust `Option<T>`, `Uuid`, and `DateTime<Utc>` types in OpenAPI?**
Enable `utoipa`'s `uuid` and `chrono` (or `time`) feature flags so `Uuid` emits `string (format: uuid)` and `DateTime<Utc>` emits `string (format: date-time)`. Be careful with double-optional `PATCH` fields—document `null` vs omitted explicitly.

**How do you stop generated TypeScript API types from going stale?**
Add a Rust binary or test that writes `openapi.json`, run `npx openapi-typescript openapi.json -o ui/src/lib/api.d.ts`, and verify `git diff --exit-code ui/src/lib/api.d.ts` in CI on every pull request.
