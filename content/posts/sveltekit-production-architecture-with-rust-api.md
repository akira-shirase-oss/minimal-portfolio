+++
title = "SvelteKit + Rust backend architecture: auth, typed clients, and same-origin deploys"
description = "Production SvelteKit tutorial with a Rust Axum backend: same-origin HttpOnly cookies, strict TypeScript, Tailwind v4, and single-origin deploys."
date = 2026-12-05T11:50:00-05:00

[taxonomies]
tags = ["web", "rust", "architecture", "reliability"]

[extra]
kind = "guide"
seo_title = "SvelteKit + Rust API Architecture: Auth & Same-Origin Guide"
related = ["sveltekit-vs-nextjs-dashboards-consoles", "rust-axum-tokio-sqlx-production-guide", "cors-error-explained-and-how-to-fix-it"]

[[extra.faqs]]
q = "How do you connect a SvelteKit frontend to a Rust Axum backend without CORS errors?"
a = "Serve both the SvelteKit UI and the Rust Axum API from the exact same origin in production (for example, behind Caddy routing /api/* to Rust and /* to the built SvelteKit assets, or embedding the static SPA directly in Axum), and use Vite's server.proxy in local development."

[[extra.faqs]]
q = "Should I use SvelteKit adapter-static or adapter-node with a Rust backend?"
a = "For authenticated dashboards, admin consoles, and SaaS Studios backed by a Rust API, adapter-static (SPA mode with fallback: 'index.html') keeps your production topology tiny: one Rust binary serving both /api/* and the static UI assets—no separate Node.js runtime to monitor on your VPS."

[[extra.faqs]]
q = "How should authentication work between SvelteKit and a Rust API?"
a = "Use same-origin HttpOnly, Secure, SameSite=Lax session cookies issued by your Rust backend. Because browser and API share one origin, cookies attach automatically to fetch('/api/...') calls, stay invisible to JavaScript/XSS, and support instant server-side logout."

[[extra.faqs]]
q = "How do you keep TypeScript types synced with a Rust backend?"
a = "Generate an OpenAPI schema from your Rust handlers (or keep a small strict TypeScript client module verified by integration tests) and run svelte-check plus vitest and Playwright browser journeys in CI on every push."
+++

Most SvelteKit tutorials either put your entire database inside `+page.server.ts` (locking your backend into Node.js) or split your frontend and backend across two separate domains—immediately creating CORS preflights, cross-site cookie headaches, and two servers to deploy and monitor.

Across every SaaS dashboard we build—[Colophon CMS Studio](@/colophon/_index.md), [Service Monitor](@/service-monitor/_index.md), [Durable Runner Inspector](@/durable-runner/_index.md), [Payment Sandbox](@/payment-sandbox/_index.md), and [AI Operations Layer](@/ai-operations-layer/_index.md)—we use a much simpler architecture: **SvelteKit (strict TypeScript + Tailwind CSS v4) compiled to static assets and served on the exact same origin as our Rust Axum API.**

Here is the complete pattern from local dev to single-binary / single-VPS production—and why it deletes an entire category of full-stack bugs.

## The architecture in one diagram

```text
Browser (https://app.example.com)
   │
   ├── GET  /studio/*     ──▶ SvelteKit static assets (HTML/JS/CSS)
   ├── GET  /api/v1/*     ──▶ Rust Axum API (same origin, HttpOnly cookie)
   └── GET  /api/v1/sse   ──▶ Rust Axum SSE stream (same origin)
```

Why **one origin** beats splitting `app.example.com` and `api.example.com`:
- **Zero [CORS errors](@/posts/cors-error-explained-and-how-to-fix-it.md) and zero `OPTIONS` preflights** in production.
- **`HttpOnly; Secure; SameSite=Lax` cookies work out of the box** (no `localStorage` JWT XSS risk—see our [JWT & cookies guide](@/posts/jwt-explained-decoding-verification-and-cookies-vs-localstorage.md)).
- **One deployable process on your VPS** (Rust + Caddy + systemd—zero Node.js daemon to keep alive in production!).

*(Need SEO-critical public marketing pages or docs? Keep those in a separate static site like Astro or Zola on Cloudflare Pages—the split we explain in [SvelteKit vs Next.js for dashboards](@/posts/sveltekit-vs-nextjs-dashboards-consoles.md).)*

## Step 1: Configure SvelteKit for static dashboard output + zero-CORS local dev

Use `@sveltejs/adapter-static` with a fallback page so client-side routing works cleanly under your dashboard prefix (e.g. `/studio` or `/`):

```javascript
// svelte.config.js
import adapter from '@sveltejs/adapter-static';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

export default {
  preprocess: vitePreprocess(),
  kit: {
    adapter: adapter({
      pages: 'build',
      assets: 'build',
      fallback: 'index.html',
    }),
  },
};
```

In local development, wire Vite's dev proxy so `fetch('/api/...')` from SvelteKit (`:5173`) forwards transparently to your local Rust Axum server (`:8080`) on the same origin:

```typescript
// vite.config.ts
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [sveltekit()],
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: false,
      },
    },
  },
});
```

## Step 2: One typed API client with consistent error envelopes

Never scatter raw `fetch()` calls and ad-hoc `try/catch` blocks across 40 Svelte components. Put one strict TypeScript wrapper in `src/lib/api.ts` that matches your Rust API's JSON error envelope:

```typescript
// src/lib/api.ts
export interface ApiError {
  status: number;
  code: string;
  message: string;
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, {
    ...init,
    headers,
    credentials: 'same-origin',
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw {
      status: res.status,
      code: body.code ?? 'request_failed',
      message: body.message ?? `Request failed (${res.status})`,
    } satisfies ApiError;
  }

  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}
```

Every `401` redirects cleanly to `/login`, every `422` validation error displays the exact server message inline, and `credentials: 'same-origin'` never leaks cookies cross-origin.

## Step 3: Serve the built SvelteKit UI right from Rust Axum

In production, your Rust Axum server serves `/api/*` first and falls back to the built SvelteKit `build/` directory (`tower_http::services::ServeDir` + `ServeFile::new("build/index.html")`):

```rust
use axum::{routing::get, Router};
use tower_http::services::{ServeDir, ServeFile};

let ui = ServeDir::new("ui/build")
    .not_found_service(ServeFile::new("ui/build/index.html"));

let app = Router::new()
    .route("/api/v1/health", get(healthz))
    .route("/api/v1/monitors", get(list_monitors).post(create_monitor))
    .fallback_service(ui)
    .with_state(state);
```

Pair that with `Cache-Control: public, max-age=31536000, immutable` on `/_app/immutable/*` (SvelteKit content-hashes every JS/CSS bundle automatically) and `Cache-Control: no-cache` on `index.html` so users immediately get new deploys without stale-chunk 404s.

## Step 4: Four checks we run in CI on every dashboard PR

1. **`npm run check` (`svelte-check`) + `tsc --noEmit`:** strict TypeScript catches API contract drift before browser tests even boot.
2. **Unit tests (`vitest`):** test client state machines, form validation, and error-envelope handling.
3. **Real browser journeys (Playwright against the live Rust binary):** sign in, create a resource, verify role boundaries (owner vs. editor), and test mobile (`390px`) + desktop (`1440px`) in light and dark mode. (Service Monitor runs 131 frontend unit tests plus 32 end-to-end browser journeys on every CI push.)
4. **Honest backend bounds:** remember that client validation is UX, never security—the Rust API must still enforce body caps, rate limits, timeouts, and graceful shutdown ([Rust Axum + Tokio + SQLx production guide](@/posts/rust-axum-tokio-sqlx-production-guide.md)).

## Frequently asked questions

**How do you connect a SvelteKit frontend to a Rust Axum backend without CORS errors?**
Serve both the SvelteKit UI and the Rust Axum API from the exact same origin in production (for example, behind Caddy routing `/api/*` to Rust and `/*` to the built SvelteKit assets, or embedding the static SPA directly in Axum), and use Vite's `server.proxy` in local development.

**Should I use SvelteKit `adapter-static` or `adapter-node` with a Rust backend?**
For authenticated dashboards, admin consoles, and SaaS Studios backed by a Rust API, `adapter-static` (SPA mode with `fallback: 'index.html'`) keeps your production topology tiny: one Rust binary serving both `/api/*` and the static UI assets—no separate Node.js runtime to monitor on your VPS.

**How should authentication work between SvelteKit and a Rust API?**
Use same-origin `HttpOnly`, `Secure`, `SameSite=Lax` session cookies issued by your Rust backend. Because browser and API share one origin, cookies attach automatically to `fetch('/api/...')` calls, stay invisible to JavaScript/XSS, and support instant server-side logout.

**How do you keep TypeScript types synced with a Rust backend?**
Generate an OpenAPI schema from your Rust handlers (or keep a small strict TypeScript client module verified by integration tests) and run `svelte-check` plus `vitest` and Playwright browser journeys in CI on every push.
