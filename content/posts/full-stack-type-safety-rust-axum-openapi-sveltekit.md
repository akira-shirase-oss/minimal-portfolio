+++
title = "End-to-end type safety: Rust Axum (utoipa OpenAPI) to SvelteKit TypeScript"
description = "Keep Rust Axum and SvelteKit TypeScript strictly in sync via utoipa OpenAPI, openapi-typescript, typed error envelopes, PATCH nullability, and CI drift checks."
date = 2026-12-05T12:25:00-05:00
updated = 2026-12-05

[taxonomies]
tags = ["rust", "web", "architecture", "reliability"]

[extra]
seo_title = "Rust Axum + SvelteKit Type Safety via utoipa OpenAPI"
kind = "guide"
related = ["sveltekit-production-architecture-with-rust-api", "axum-intoresponse-error-handling-mapping-sqlx-postgres-errors", "rust-axum-tokio-sqlx-production-guide"]

[[extra.faqs]]
q = "How do you share types between a Rust Axum backend and a SvelteKit TypeScript frontend?"
a = "Annotate your Axum request/response structs and handlers with utoipa to emit an OpenAPI 3.1 JSON spec directly from Rust, generate TypeScript definitions with openapi-typescript, and consume them in SvelteKit via openapi-fetch—with a CI check that fails if the spec drifts."

[[extra.faqs]]
q = "Is OpenAPI better than tRPC when your backend is Rust?"
a = "Yes. tRPC requires a TypeScript server, whereas OpenAPI works across languages, powers your public API docs site (such as Astro Starlight API reference pages) automatically, and gives SvelteKit full compile-time TypeScript checking with zero runtime overhead."

[[extra.faqs]]
q = "How do you handle Rust Option<T>, Uuid, and DateTime<Utc> types in OpenAPI?"
a = "Enable utoipa's uuid and chrono (or time) feature flags so Uuid emits string (format: uuid) and DateTime<Utc> emits string (format: date-time). For PATCH endpoints that distinguish 'field omitted' from 'set field to null', model explicit double-optional wrappers and document nullable fields cleanly."

[[extra.faqs]]
q = "How do you stop generated TypeScript API types from going stale?"
a = "Add a Rust binary or test that writes openapi.json, run npx openapi-typescript openapi.json -o ui/src/lib/api-schema.d.ts, and verify git diff --exit-code openapi.json ui/src/lib/api-schema.d.ts in CI on every pull request."
+++

The #1 argument teams make for putting their backend in Node.js/tRPC instead of Rust is **"end-to-end type safety."** Rename a field from `slug` to `handle` in your Rust struct, forget to update one SvelteKit form, and production silently sends `undefined` or renders a blank row.

You do not need a TypeScript backend to get airtight full-stack type safety. **OpenAPI generated straight from your Rust Axum structs (`utoipa`) + `openapi-typescript` + `openapi-fetch`** gives your SvelteKit frontend compile-time autocomplete on every path, query param, JSON request body, success payload, and error envelope—*and* generates your public API documentation from the exact same committed `openapi.json`!

We pair Rust Axum backends with strict-TypeScript SvelteKit dashboards across [Colophon CMS](@/colophon/_index.md), [Service Monitor](@/service-monitor/_index.md), [Durable Runner](@/durable-runner/_index.md), [Payment Sandbox](@/payment-sandbox/_index.md), and [AI Operations Layer](@/ai-operations-layer/_index.md). Here is the complete 4-step contract pipeline—including error envelopes, `PATCH` nullability, and CI drift prevention.

## How the single-source-of-truth contract flows

```text
Rust Axum structs & handlers (serde + utoipa::ToSchema + #[utoipa::path])
         │
         ▼  cargo run --bin export-openapi > openapi.json   (zero DB needed!)
   openapi.json (committed in repo)
         ├──► npx openapi-typescript ──► ui/src/lib/api-schema.d.ts ──► SvelteKit openapi-fetch
         └──► Product docs site (Astro Starlight API reference)
```

Notice what never happens: nobody hand-writes duplicate TypeScript interfaces in `ui/src/lib/types.ts`, and nobody hand-edits API docs that drift out of date two weeks after launch.

## Step 1: Derive OpenAPI directly from your Rust Axum structs (`utoipa`)

Enable `utoipa`'s `axum_extras`, `uuid`, and `chrono` features in `Cargo.toml`, then annotate both your success payloads **and** your shared `ApiErrorBody` envelope ([Axum `IntoResponse` & SQLSTATE error mapping](@/posts/axum-intoresponse-error-handling-mapping-sqlx-postgres-errors.md)):

```rust
use axum::{extract::{Query, State}, http::StatusCode, Json};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, OpenApi, ToSchema};
use uuid::Uuid;

#[derive(Serialize, ToSchema)]
pub struct ApiErrorBody {
    pub code: String,
    pub message: String,
}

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
    pub created_at: DateTime<Utc>,
}

#[derive(Deserialize, IntoParams)]
pub struct ListMonitorsQuery {
    pub limit: Option<u32>,
    pub cursor: Option<String>,
}

#[utoipa::path(
    post,
    path = "/api/v1/monitors",
    request_body = CreateMonitorRequest,
    responses(
        (status = 201, description = "Monitor created", body = MonitorResponse),
        (status = 409, description = "Duplicate monitor", body = ApiErrorBody),
        (status = 422, description = "Validation error", body = ApiErrorBody)
    )
)]
pub async fn create_monitor(
    State(state): State<AppState>,
    Json(req): Json<CreateMonitorRequest>,
) -> Result<(StatusCode, Json<MonitorResponse>), AppError> {
    let created = state.monitors.create(req).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

#[derive(OpenApi)]
#[openapi(
    paths(create_monitor),
    components(schemas(ApiErrorBody, CreateMonitorRequest, MonitorResponse))
)]
pub struct ApiDoc;
```

Emit `openapi.json` deterministically from a tiny binary (`src/bin/export-openapi.rs`) that requires zero database or network access:

```rust
fn main() {
    println!("{}", my_server::ApiDoc::openapi().to_pretty_json().unwrap());
}
```

## Step 2: Generate TypeScript types & call them in SvelteKit

Generate zero-runtime `.d.ts` definitions straight from `openapi.json`:

```bash
npx openapi-typescript openapi.json -o ui/src/lib/api-schema.d.ts
```

Wrap **`openapi-fetch`** (~6 KB over native `fetch`) in `ui/src/lib/client.ts` using same-origin cookies (`credentials: 'same-origin'`—see our [SvelteKit + Rust backend architecture](@/posts/sveltekit-production-architecture-with-rust-api.md)):

```typescript
// ui/src/lib/client.ts
import createClient from 'openapi-fetch';
import type { paths } from './api-schema';

export const api = createClient<paths>({
  baseUrl: '',
  credentials: 'same-origin',
});
```

Now every SvelteKit call is strictly checked by `svelte-check` and `tsc` on URL paths, query parameters, request body fields, **and** error envelopes:

```typescript
const { data, error, response } = await api.POST('/api/v1/monitors', {
  body: {
    name: 'Colophon API',
    url: 'https://colophonapp.404human.dev/healthz',
    interval_secs: 30,
  },
});

if (error) {
  // Typed directly as ApiErrorBody ({ code: string; message: string })
  showBanner(`${response.status}: ${error.code} — ${error.message}`);
} else {
  // Typed directly as MonitorResponse ({ id, name, status, created_at })
  monitors = [data, ...monitors];
}
```

Rename `interval_secs` to `poll_interval_secs` in Rust → regenerate `openapi.json` → `npm run check` immediately pinpoints every Svelte component that still sends the old field name!

## Step 3: Four edge cases that trip teams up (and exact fixes)

| Edge case | What breaks silently | Clean contract fix |
|---|---|---|
| **1. `PATCH` omitted vs. explicit `null`** | Standard `Option<String>` cannot tell `{}` ("leave unchanged") apart from `{"notes": null}` ("clear notes") | Use a 3-state enum (`Missing`, `Null`, `Value(T)`) with custom `Deserialize` + explicit `nullable` OpenAPI schema |
| **2. 64-bit integers (`i64` / `u64`) in JS** | JavaScript `number` loses integer precision above `2^53 - 1` | Serialize 64-bit IDs or huge ledger totals as strings (or cap validated ranges cleanly) |
| **3. Forgetting `#[serde(rename_all = "snake_case")]` on enums** | Rust serializes `Status::InProgress` as `"InProgress"` while UI expects `"in_progress"` | Put `#[serde(rename_all = "snake_case")]` consistently on every API enum |
| **4. Undocumented `401` / `429` / `503` responses** | Frontend ignores rate-limit or session-expiry errors | Handle `401` (redirect to `/login`) and `429`/`503` (`Retry-After`) in one global `openapi-fetch` middleware |

### Adding a global `401` redirect middleware in `openapi-fetch`

```typescript
api.use({
  async onResponse({ response }) {
    if (response.status === 401 && typeof window !== 'undefined') {
      window.location.assign('/login');
    }
    return response;
  },
});
```

## Step 4: Lock contract sync + unit tests in CI (zero drift)

Generated files only prevent bugs if CI refuses to merge stale specs. Add this job to GitHub Actions:

```yaml
- name: Verify OpenAPI, generated TS types, and SvelteKit build stay in sync
  run: |
    cargo run --locked --bin export-openapi > openapi.json
    npx openapi-typescript openapi.json -o ui/src/lib/api-schema.d.ts
    git diff --exit-code openapi.json ui/src/lib/api-schema.d.ts
    cd ui && npm ci && npm run check && npm test
```

### Fast Rust contract test (catch broken `$ref`s without booting a server)

Add a unit test directly inside your Rust server crate so `cargo test` verifies the generated OpenAPI document contains valid JSON, your expected version, and zero dangling component schemas:

```rust
#[test]
fn openapi_spec_is_valid_and_includes_monitor_routes() {
    let spec = my_server::ApiDoc::openapi();
    let json = serde_json::to_value(&spec).expect("valid OpenAPI JSON");
    assert!(json["paths"]["/api/v1/monitors"]["post"].is_object());
    assert!(json["components"]["schemas"]["ApiErrorBody"].is_object());
    assert!(json["components"]["schemas"]["MonitorResponse"].is_object());
}
```

Pin `openapi-typescript` as an exact `devDependency` inside `ui/package.json` (instead of running unpinned `npx`) so an upstream generator release never causes surprise diff noise in CI. Pair that with the CI drift step above and Playwright end-to-end journeys against the live compiled Rust binary—and your Rust backend, SvelteKit dashboard, and Astro Starlight API docs stay locked in step automatically. Because `openapi-typescript` generates pure `.d.ts` compile-time types with zero runtime schema-validation bundles, your production SvelteKit JavaScript stays tiny while still catching breaking backend struct changes immediately during `npm run check`.

## Frequently asked questions

**How do you share types between a Rust Axum backend and a SvelteKit TypeScript frontend?**
Annotate your Axum request/response structs and handlers with `utoipa` to emit an OpenAPI 3.1 JSON spec directly from Rust, generate TypeScript definitions with `openapi-typescript`, and consume them in SvelteKit via `openapi-fetch`—with a CI check that fails if the spec drifts.

**Is OpenAPI better than tRPC when your backend is Rust?**
Yes. tRPC requires a TypeScript server, whereas OpenAPI works across languages, powers your public API docs site (such as Astro Starlight API reference pages) automatically, and gives SvelteKit full compile-time TypeScript checking with zero runtime overhead.

**How do you handle Rust `Option<T>`, `Uuid`, and `DateTime<Utc>` types in OpenAPI?**
Enable `utoipa`'s `uuid` and `chrono` (or `time`) feature flags so `Uuid` emits `string (format: uuid)` and `DateTime<Utc>` emits `string (format: date-time)`. For `PATCH` endpoints that distinguish "field omitted" from "set field to null", model explicit double-optional wrappers and document nullable fields cleanly.

**How do you stop generated TypeScript API types from going stale?**
Add a Rust binary or test that writes `openapi.json`, run `npx openapi-typescript openapi.json -o ui/src/lib/api-schema.d.ts`, and verify `git diff --exit-code openapi.json ui/src/lib/api-schema.d.ts` in CI on every pull request.
