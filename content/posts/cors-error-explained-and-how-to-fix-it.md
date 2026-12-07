+++
title = "CORS errors explained: the 5 failures every developer hits"
description = "Why CORS errors happen in browsers (but not curl/Postman), the 5 exact misconfigurations that trigger them, why public CORS proxies are unsafe, and real fixes."
date = 2026-12-05T10:45:00-05:00

[taxonomies]
tags = ["security", "web", "architecture", "reliability"]

[extra]
noindex = true
kind = "guide"
seo_title = "CORS Error Explained: 5 Root Causes & Real Backend Fixes"
related = ["api-security-checklist-with-tests", "caddy-vs-nginx-reverse-proxy", "self-hosting-web-apps-vps-caddy-systemd-neon-cloudflare"]

[[extra.faqs]]
q = "Why does my API work in Postman and curl, but throw a CORS error in the browser?"
a = "CORS (Cross-Origin Resource Sharing) is enforced exclusively by web browsers to protect logged-in users from malicious websites reading private API responses on their behalf. curl, Postman, and server-to-server HTTP clients are not browsers and ignore CORS headers completely."

[[extra.faqs]]
q = "Why does Access-Control-Allow-Origin: * fail when sending cookies or credentials?"
a = "The Fetch/CORS specification forbids wildcard (*) origins when a request includes credentials (cookies, HTTP auth, or credentials: 'include'). Your backend must echo an exact allowlisted origin (for example, https://app.example.com) along with Access-Control-Allow-Credentials: true and Vary: Origin."

[[extra.faqs]]
q = "Are free public CORS proxies like allorigins safe to use in production?"
a = "No. Routing browser requests through a third-party CORS proxy sends your users' traffic, URLs, API tokens, and responses through an untrusted external server—and introduces an external single point of failure. Fix CORS on the API server, serve the UI and API on the same origin, or proxy through your own backend."

[[extra.faqs]]
q = "How do I eliminate CORS errors completely in a web app?"
a = "Serve your frontend and backend API from the exact same origin (same scheme, host, and port—for example, Caddy routing /api/* to your backend and /* to your frontend under https://app.example.com). Same-origin requests never trigger CORS or preflight OPTIONS calls."
+++

Every web developer has stared at this red line in DevTools at least once:

```text
Access to fetch at 'https://api.example.com/v1/orders' from origin 'https://app.example.com'
has been blocked by CORS policy: No 'Access-Control-Allow-Origin' header is present on the requested resource.
```

Then you copy the exact same URL into `curl` or Postman, it returns `200 OK`, and you wonder why the browser is fighting you.

**CORS is not a server firewall—it is a browser security boundary.** Without it, any shady website you visit in Tab B could silently call `fetch("https://your-bank.example/api/balances", { credentials: "include" })` using your cookies from Tab A and exfiltrate the JSON response. The browser blocks Tab B from *reading* the response unless the target API explicitly opts that origin in via response headers.

Here are the **5 exact CORS errors** developers hit in real apps, why third-party "CORS proxy" URLs are a trap, and the exact fixes in Axum, Caddy, and same-origin deployments.

## What counts as a "different origin"?

Two URLs share an origin only if **all three** match: **scheme + host + port**.

| Page URL | API URL | Same origin? | Why |
|---|---|---|---|
| `https://app.example.com` | `https://app.example.com/api/me` | **Yes** | Scheme, host, and port all match |
| `https://app.example.com` | `https://api.example.com/me` | **No** | Different subdomain (`app.` vs `api.`) |
| `http://localhost:5173` | `http://localhost:8080/api/me` | **No** | Different port (`5173` vs `8080`) |
| `http://example.com` | `https://example.com/api/me` | **No** | Different scheme (`http` vs `https`) |

## The 5 CORS errors every developer hits (and exact fixes)

### 1. Missing `Access-Control-Allow-Origin` on the response
**Symptom:** `No 'Access-Control-Allow-Origin' header is present on the requested resource.`

**Why it happens (two hidden cases):**
- The backend literally did not attach CORS middleware.
- **The sneaky case:** Your API *has* CORS middleware, **but crashed with a `500` or got rejected by a reverse proxy (`502` / `413`) before the CORS middleware ran!** DevTools reports a scary "CORS error" even though the real bug is a `500` or `502` on the server. Always inspect the HTTP status code in the Network tab first.

### 2. Using `Access-Control-Allow-Origin: *` with cookies (`credentials: 'include'`)
**Symptom:** `The value of the 'Access-Control-Allow-Origin' header in the response must not be the wildcard '*' when the request's credentials mode is 'include'.`

**Fix:** Never return `*` for authenticated APIs. Validate the incoming `Origin` header against an **explicit allowlist**, echo that exact origin back, and always include **`Vary: Origin`** so CDNs/caches never serve Origin A's header to Origin B:

```http
Access-Control-Allow-Origin: https://app.example.com
Access-Control-Allow-Credentials: true
Vary: Origin
```

**Security warning:** Never blindly reflect *any* incoming `Origin` header (`Access-Control-Allow-Origin: $http_origin`) alongside `Access-Control-Allow-Credentials: true`—that completely defeats the Same-Origin Policy and turns every website on the internet into a trusted caller.

### 3. Preflight `OPTIONS` request fails (`401`, `404`, or `405`)
**Symptom:** `Response to preflight request doesn't pass access control check: It does not have HTTP ok status.`

**Why it happens:** Sending a JSON body (`Content-Type: application/json`), an `Authorization` header, or `PUT`/`DELETE` triggers an automatic browser **preflight `OPTIONS`** request *before* your real request. Notice that **preflight `OPTIONS` requests never carry cookies or `Authorization` headers!** If your auth middleware runs before your CORS middleware, it rejects `OPTIONS` with `401 Unauthorized`.

**Fix:** Mount CORS middleware **outside** (before) authentication middleware, answer `OPTIONS` with `204 No Content`, and list allowed methods and headers explicitly:

```http
HTTP/1.1 204 No Content
Access-Control-Allow-Origin: https://app.example.com
Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, OPTIONS
Access-Control-Allow-Headers: Authorization, Content-Type, Idempotency-Key
Access-Control-Max-Age: 600
Vary: Origin
```

### 4. Custom response headers vanish in JavaScript
**Symptom:** Your server returns `X-Request-Id` or `Retry-After`, you see it in DevTools, yet `res.headers.get("X-Request-Id")` returns `null` in JS.

**Fix:** By default, browsers only expose a tiny set of "CORS-safelisted" response headers to JavaScript. Explicitly expose custom headers from the server:

```http
Access-Control-Expose-Headers: X-Request-Id, Retry-After, Idempotent-Replayed
```

### 5. Reaching for a public CORS proxy (`allorigins`, `cors-anywhere`, etc.)
When developers hit a CORS error calling a third-party API from browser JavaScript, Stack Overflow threads often suggest prefixing the URL with a public CORS proxy (like `api.allorigins.win/raw?url=...`).

**Do not do this in production** (or with any private data):
- Every request, query string, and response passes through a third-party server you do not control.
- Any API key sent from the browser is exposed both to your users' DevTools *and* to the proxy operator.
- Public proxies rate-limit, go down without notice, or get abused and blocked by upstream APIs.

**Real fix:** Call third-party APIs from **your own backend endpoint** (which holds the API key safely and caches responses), and let your browser call your own backend on the same origin.

## The cleanest architecture: eliminate CORS with same-origin routing

Across our hosted SaaS products ([Colophon CMS](@/colophon/_index.md), [Service Monitor](@/service-monitor/_index.md), [Durable Runner](@/durable-runner/_index.md)), we serve the SvelteKit UI and the Rust API on **one origin** behind Caddy (`https://app.example.com/` and `https://app.example.com/api/*`):

- **Zero CORS headers needed** in production.
- **Zero extra `OPTIONS` preflight round-trips** slowing down every `POST` / `PATCH`.
- Simple `HttpOnly; Secure; SameSite=Lax` session cookies work cleanly without cross-site cookie headaches.

During local development (e.g., SvelteKit on `:5173` calling Rust Axum on `:8080`), configure Vite's dev proxy (`server.proxy['/api'] = 'http://127.0.0.1:8080'`) so local dev stays same-origin too.

### When you genuinely need cross-origin CORS (Rust Axum example)

If you operate a public API consumed directly by browser apps on other domains, configure `tower-http`'s `CorsLayer` with an explicit allowlist and place it as an outer layer:

```rust
use axum::http::{header, HeaderValue, Method};
use tower_http::cors::CorsLayer;

let cors = CorsLayer::new()
    .allow_origin([
        "https://app.example.com".parse::<HeaderValue>().unwrap(),
    ])
    .allow_methods([Method::GET, Method::POST, Method::PATCH, Method::DELETE])
    .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE])
    .allow_credentials(true);
```

Always add an automated integration test (see our [API security checklist with concrete tests](@/posts/api-security-checklist-with-tests.md)) that sends `Origin: https://evil.example` and asserts `Access-Control-Allow-Origin` is **not** returned.

## Debugging any CORS error in 15 seconds with `curl`

Simulate the exact browser preflight request from your terminal so you can see the raw headers without DevTools noise:

```bash
curl -i -X OPTIONS https://api.example.com/v1/orders \
  -H "Origin: https://app.example.com" \
  -H "Access-Control-Request-Method: POST" \
  -H "Access-Control-Request-Headers: Authorization, Content-Type"
```

Check three lines in the output: status is `200`/`204`, `Access-Control-Allow-Origin` matches your exact `Origin`, and `Access-Control-Allow-Headers` includes every header your browser requested.

## Frequently asked questions

**Why does my API work in Postman and `curl`, but throw a CORS error in the browser?**
CORS (Cross-Origin Resource Sharing) is enforced exclusively by web browsers to protect logged-in users from malicious websites reading private API responses on their behalf. `curl`, Postman, and server-to-server HTTP clients are not browsers and ignore CORS headers completely.

**Why does `Access-Control-Allow-Origin: *` fail when sending cookies or credentials?**
The Fetch/CORS specification forbids wildcard (`*`) origins when a request includes credentials (cookies, HTTP auth, or `credentials: 'include'`). Your backend must echo an exact allowlisted origin (for example, `https://app.example.com`) along with `Access-Control-Allow-Credentials: true` and `Vary: Origin`.

**Are free public CORS proxies like `allorigins` safe to use in production?**
No. Routing browser requests through a third-party CORS proxy sends your users' traffic, URLs, API tokens, and responses through an untrusted external server—and introduces an external single point of failure. Fix CORS on the API server, serve the UI and API on the same origin, or proxy through your own backend.

**How do I eliminate CORS errors completely in a web app?**
Serve your frontend and backend API from the exact same origin (same scheme, host, and port—for example, Caddy routing `/api/*` to your backend and `/*` to your frontend under `https://app.example.com`). Same-origin requests never trigger CORS or preflight `OPTIONS` calls.
