+++
title = "SSE vs WebSockets vs Polling for live dashboards"
description = "SSE vs WebSockets vs HTTP polling for live dashboards: working Rust Axum SSE + EventSource code, reconnect gaps, proxy buffering traps, and HTTP/2 limits."
date = 2026-11-23T13:45:00-05:00
updated = 2026-12-07

[taxonomies]
tags = ["architecture", "reliability", "rust"]

[extra]
seo_title = "WebSocket vs SSE vs Polling: When to Use Each (With Code)"
kind = "guide"
related = ["sqlx-pglistener-silently-drops-notifications", "axum-graceful-shutdown-sse-502", "caddy-vs-nginx-reverse-proxy"]

[[extra.faqs]]
q = "When should I choose Server-Sent Events (SSE) over WebSockets?"
a = "Choose SSE for live dashboards, notifications, status feeds, and LLM token streaming where updates flow server-to-browser. SSE runs over standard HTTP/1.1 and HTTP/2, reconnects automatically with Last-Event-ID, and avoids custom WebSocket proxy plumbing."

[[extra.faqs]]
q = "When are WebSockets actually necessary?"
a = "Use WebSockets when you need high-frequency, low-latency bidirectional messaging from both client and server—such as collaborative editors, multiplayer games, or live audio/terminal streams."

[[extra.faqs]]
q = "What breaks SSE streams during production deploys?"
a = "Long-lived SSE connections block graceful HTTP server shutdown unless you cancel active SSE streams via a CancellationToken when SIGTERM arrives—otherwise deploys hang until hard kill and drop in-flight requests."

[[extra.faqs]]
q = "Why do SSE events stall behind Nginx or Cloudflare until the stream closes?"
a = "Reverse proxies buffer upstream HTTP responses by default. Send X-Accel-Buffering: no and Cache-Control: no-cache from your backend, disable proxy_buffering in Nginx (or set flush_interval -1 in Caddy), and emit periodic keep-alive comments every 15 seconds."
+++

**Use Server-Sent Events (SSE) for live dashboards, status feeds, deploy logs, and AI token streaming where updates flow server → browser.** SSE runs over plain HTTP/2, inherits your same-origin `HttpOnly` session cookies automatically, and reconnects on its own via the browser's `EventSource` API. **Use WebSockets only when the browser sends high-frequency messages back (chat, collaborative cursors, multiplayer state). Use plain HTTP polling when updates every 15–60 seconds are plenty and you want zero long-lived sockets.**

In [Colophon CMS](@/colophon/_index.md), live Studio updates run on **SSE backed by PostgreSQL `LISTEN`/`NOTIFY` change hints** (`events.rs`), never WebSockets. Here is the exact trade-off table, working Rust Axum + browser `EventSource` code, and the four production proxy/deploy traps that break real-time streams.

## SSE vs. WebSockets vs. Polling at a glance

| Dimension | HTTP Polling | Server-Sent Events (SSE) | WebSockets |
|---|---|---|---|
| **Direction** | Request / response | Server → Client (one-way) | Full-duplex (bidirectional) |
| **Wire protocol** | Plain HTTP | Plain HTTP (`text/event-stream`) | `Upgrade: websocket` (separate framing) |
| **Browser auto-reconnect** | N/A | Built into `EventSource` (+ `Last-Event-ID`) | Manual (must code backoff, jitter & ping/pong) |
| **Same-origin cookies & auth** | Standard `HttpOnly` cookies | Standard `HttpOnly` cookies | Cookies work, but no custom headers in browser API; check `Origin` against CSWSH! |
| **HTTP/2 multiplexing** | Native | **Native** (eliminates the HTTP/1.1 6-tab connection cap!) | Still upgrades per-TCP stream in most setups |
| **Proxy & firewall friction** | Zero | Low (just disable proxy buffering + send keepalive comments) | Higher (explicit `Upgrade` headers, idle timeout drops, load-balancer stickiness) |
| **Best fit** | Slow metrics, CDN-cacheable reads | Live dashboards, job progress, CMS edits, LLM streaming | Collaborative whiteboards, live chat, games, binary telemetry |

## Working Rust Axum SSE endpoint (with graceful shutdown & keep-alive)

A production SSE handler needs three things toy examples omit:
1. **`KeepAlive::new().interval(Duration::from_secs(15))`** so Cloudflare, Caddy, and corporate firewalls don't reap quiet streams after 60–100 seconds.
2. **`CancellationToken` wired to `SIGTERM`** so `axum::serve(...).with_graceful_shutdown(...)` closes open SSE streams immediately during deploys instead of hanging until `SIGKILL` ([how we cut deploy 502s from 3/407 to 0/411 probes](@/posts/axum-graceful-shutdown-sse-502.md)).
3. **`X-Accel-Buffering: no` and `Cache-Control: no-cache`** so Nginx/proxies flush every frame immediately.

```rust
use axum::{
    extract::State,
    http::{header, HeaderMap, HeaderValue},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse,
    },
};
use futures_util::stream::Stream;
use std::{convert::Infallible, time::Duration};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
pub struct EventHub {
    pub tx: broadcast::Sender<String>,
    pub shutdown: CancellationToken,
}

pub async fn sse_events(State(hub): State<EventHub>) -> impl IntoResponse {
    let mut rx = hub.tx.subscribe();
    let shutdown = hub.shutdown.clone();

    let stream = async_stream::stream! {
        // Tell newly connected (or reconnected) tabs to sync authoritative state
        yield Ok::<Event, Infallible>(Event::default().event("resync").data("{}"));

        loop {
            tokio::select! {
                _ = shutdown.cancelled() => {
                    // Close stream cleanly on SIGTERM so deploys drain in milliseconds
                    break;
                }
                msg = rx.recv() => {
                    match msg {
                        Ok(payload) => {
                            yield Ok(Event::default().event("change").data(payload));
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            // Slow consumer missed events: tell UI to re-fetch via REST
                            yield Ok(Event::default().event("resync").data("{}"));
                        }
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    };

    let mut headers = HeaderMap::new();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    headers.insert("x-accel-buffering", HeaderValue::from_static("no"));

    (
        headers,
        Sse::new(stream).keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .text("keepalive"),
        ),
    )
}
```

### Browser client (`EventSource` with debounced resync)

```typescript
export function subscribeDashboardEvents(onResync: () => void): () => void {
  const es = new EventSource('/api/v1/events', { withCredentials: true });
  let timer: ReturnType<typeof setTimeout> | null = null;

  const scheduleRefresh = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      onResync();
    }, 150);
  };

  es.addEventListener('change', scheduleRefresh);
  es.addEventListener('resync', scheduleRefresh);

  return () => {
    if (timer) clearTimeout(timer);
    es.close();
  };
}
```

## Four production traps that break live streams

### 1. Treating the stream as the source of truth (the reconnect gap)
Laptops sleep, Wi-Fi switches, and mobile users ride elevators. Never build a dashboard that assumes it receives 100% of incremental diffs without loss:
- **Stream tiny change hints, not full state** (`{"collection":"posts"}` or `resync`) and let the client fetch the authoritative REST endpoint (debounced to ~150 ms so burst writes trigger one fetch).
- **Handle database listener gaps explicitly:** If Postgres `LISTEN`/`NOTIFY` feeds your broadcast channel, remember [`sqlx::PgListener::recv()` silently drops notifications during reconnects](@/posts/sqlx-pglistener-silently-drops-notifications.md). Loop on `try_recv()`, and when `Ok(None)` signals a reconnect gap, emit `resync` to every connected tab!

### 2. The HTTP/1.1 6-connection browser limit
Over plain HTTP/1.1, browsers allow at most **6 concurrent connections per origin**. Open 6 dashboard tabs each holding an SSE stream over HTTP/1.1, and tab #7 freezes completely—even normal `fetch()` API calls hang waiting for a free socket!

**Fix:** Always serve production over **HTTP/2 (HTTPS)** via Caddy or Cloudflare—HTTP/2 multiplexes dozens of SSE streams and API calls over a single TCP connection cleanly. (In local dev over HTTP/1.1, close `EventSource` on `visibilitychange` or use HTTP/2 locally if you open many tabs.)

### 3. Reverse-proxy buffering swallowing SSE frames
Nginx enables `proxy_buffering on;` by default, holding small SSE frames in memory until 4 KB accumulates—so events appear 3 minutes late or only on disconnect. Set `X-Accel-Buffering: no` in your app and `flush_interval -1` in Caddy (or `proxy_buffering off;` in Nginx—see our side-by-side configs in [Caddy vs Nginx](@/posts/caddy-vs-nginx-reverse-proxy.md)).

### 4. Holding a database connection per open SSE client
Never borrow a `sqlx::PgPool` connection inside an SSE handler loop! With 50 browser tabs open against a 20-connection pool, the entire app immediately deadlocks. Use **one** shared background `PgListener` task fanning out over an in-memory `tokio::sync::broadcast::Sender`.

## Resuming ordered event streams with `Last-Event-ID`

If your dashboard shows an ordered activity feed or log tail where you want to replay missed events without refetching everything, assign a monotonic integer `id` to every SSE `Event` (`Event::default().id(seq.to_string()).data(payload)`). When a browser drops and reconnects, `EventSource` automatically sends a `Last-Event-ID: 42` HTTP header on the reconnect `GET`. Your Axum handler reads `headers.get("last-event-id")`, replays any buffered events with `seq > 42` from memory or Postgres, and emits `event: resync` only if the client fell further behind than your replay window.

## Verify your live SSE endpoint from the terminal

```bash
# Confirm headers (text/event-stream, no-cache) and immediate streaming without buffering (-N)
curl -N -i --max-time 20 https://app.example.com/api/v1/events
```

You should see `HTTP/2 200`, `content-type: text/event-stream`, an immediate `event: resync` line, and a `: keepalive` heartbeat within 15 seconds—plus an instant clean EOF (not a hang) when you send `SIGTERM` to your server.

## Frequently asked questions

**When should I choose Server-Sent Events (SSE) over WebSockets?**
Choose SSE for live dashboards, notifications, status feeds, and LLM token streaming where updates flow server-to-browser. SSE runs over standard HTTP/1.1 and HTTP/2, reconnects automatically with `Last-Event-ID`, and avoids custom WebSocket proxy plumbing.

**When are WebSockets actually necessary?**
Use WebSockets when you need high-frequency, low-latency bidirectional messaging from both client and server—such as collaborative editors, multiplayer games, or live audio/terminal streams.

**What breaks SSE streams during production deploys?**
Long-lived SSE connections block graceful HTTP server shutdown unless you cancel active SSE streams via a `CancellationToken` when `SIGTERM` arrives—otherwise deploys hang until hard kill and drop in-flight requests.

**Why do SSE events stall behind Nginx or Cloudflare until the stream closes?**
Reverse proxies buffer upstream HTTP responses by default. Send `X-Accel-Buffering: no` and `Cache-Control: no-cache` from your backend, disable `proxy_buffering` in Nginx (or set `flush_interval -1` in Caddy), and emit periodic keep-alive comments every 15 seconds.
