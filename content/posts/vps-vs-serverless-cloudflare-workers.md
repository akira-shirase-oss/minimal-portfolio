+++
title = "Single VPS vs Serverless (Cloudflare Workers / AWS Lambda)"
description = "Single VPS vs serverless (Cloudflare Workers / AWS Lambda) compared by failure modes: background loops, Postgres pools, billing spikes, and hybrid setup."
date = 2026-11-23T12:45:00-05:00
updated = 2026-12-05

[taxonomies]
tags = ["architecture", "reliability"]

[extra]
noindex = true
kind = "guide"
related = ["self-hosting-web-apps-vps-caddy-systemd-neon-cloudflare", "cloudflare-pages-vs-vercel-static-sites", "pgbouncer-and-postgresql-connection-pooling-guide"]

[[extra.faqs]]
q = "When is a single VPS better than serverless (Cloudflare Workers or AWS Lambda)?"
a = "A single VPS beats serverless whenever your app runs always-on background work (cron schedulers, transactional outbox workers, live SSE/WebSocket streams, persistent Postgres/SQLite connections) or when you want flat, predictable monthly billing with zero vendor lock-in."

[[extra.faqs]]
q = "Why do serverless functions struggle with traditional PostgreSQL connections?"
a = "Serverless platforms spin up dozens or hundreds of short-lived isolates/containers during traffic bursts. Because PostgreSQL spawns one OS process per connection, serverless backends rapidly hit 'too many clients already' unless you add PgBouncer or an HTTP/WebSocket database proxy."

[[extra.faqs]]
q = "Can a single $12/month VPS handle real production SaaS traffic?"
a = "Yes—a single 2 GB VPS running a compiled Rust or Go server behind Cloudflare (caching static assets and public reads) comfortably handles thousands of requests per second and multiple side-by-side services without breaking a sweat."

[[extra.faqs]]
q = "When should I still choose Cloudflare Workers or AWS Lambda over a VPS?"
a = "Choose serverless for genuinely stateless request/response glue—edge auth/redirects, image resizing, webhook fan-out, bursty batch jobs, or apps that sit idle 99% of the week and need global edge latency without OS maintenance."
+++

**Choose a single always-on VPS (with Cloudflare in front) when your app needs persistent background loops, long-lived database pools, scheduled jobs, or live SSE/WebSocket streams—and you want flat, predictable billing.** **Choose serverless (Cloudflare Workers, AWS Lambda) when your workload is genuinely stateless, bursty, globally latency-sensitive at the edge, or sits idle 99% of the time.**

We explicitly evaluated Cloudflare Workers and Containers for our SaaS family ([Colophon CMS](@/colophon/_index.md), [Service Monitor](@/service-monitor/_index.md), [Durable Runner](@/durable-runner/_index.md)) and chose **Cloudflare Pages for static sites + one always-on DigitalOcean VPS for our Rust servers.** Here is the honest failure-mode math behind that choice—plus the hybrid pattern that gets the best of both worlds.

## Single VPS vs. Serverless at a glance

| Dimension | Single VPS (+ Cloudflare Edge) | Serverless (Workers / Lambda) |
|---|---|---|
| **Always-on loops (schedulers, outbox, SSE)** | **Native** — one long-lived binary under `systemd` | Awkward — scale-to-zero kills loops; forces proprietary Cron/Queues/Durable Objects |
| **PostgreSQL / SQLite connections** | Persistent `PgPool`, `PgListener`, or local NVMe SQLite WAL | Connection storms without HTTP proxies or [PgBouncer](@/posts/pgbouncer-and-postgresql-connection-pooling-guide.md) |
| **Cold starts** | **Zero** | ~0–10 ms (V8 Workers) to 150 ms–2 s (Lambda VPC / containers) |
| **Execution time limits** | Unlimited (bounded by your own timeouts) | Hard per-invocation CPU/wall caps (ms to 15 min) |
| **Cost under a retry loop or DDoS** | **Flat monthly bill** ($6–$24/mo); overload sheds cleanly with `503` | Usage-based meter can spike sharply without strict spend alarms |
| **Global compute latency** | One origin region + Cloudflare CDN caching for public reads | Compute executes in 100+ edge POPs near every caller |
| **OS patching & operations** | You own `systemd`, Caddy, UFW, and backup drills | Provider owns OS, runtime patching, and autoscaling |

## Four real backend features that break on scale-to-zero platforms

Serverless demos always benchmark `GET /hello-world`. Look at what a real production SaaS backend actually does all day long:

1. **Scheduled publishing & periodic checks:** [Colophon CMS](@/colophon/_index.md) publishes scheduled entries on exact timestamps, and [Service Monitor](@/service-monitor/_index.md) probes customer URLs every 30 seconds—even when zero humans are logged into the dashboard.
2. **Transactional outbox workers:** Draining webhook and rebuild queues continuously with bounded concurrency and lease recovery ([transactional outbox in Rust + Postgres](@/posts/transactional-outbox-rust-postgresql.md)).
3. **Long-lived `LISTEN`/`NOTIFY` and SSE streams:** Holding open `text/event-stream` tabs and a single persistent PostgreSQL `PgListener` socket ([SSE vs WebSockets](@/posts/sse-vs-websockets-vs-polling-live-dashboards.md)).
4. **Local NVMe durability:** Running single-node SQLite WAL (Service Monitor) or a framed `fsync`ed append-only job journal ([Durable Runner](@/durable-runner/_index.md)).

On a scale-to-zero platform, every one of those four forces you to stitch together proprietary add-ons (managed queues, cron triggers, Durable Objects, serverless DB proxies)—multiplying local-dev drift and vendor lock-in. On one $12/month VPS running compiled Rust binaries under [hardened `systemd` units](@/posts/bulletproof-systemd-unit-files-for-web-services.md), all four live inside a 25 MB RSS process you can reproduce identically on your laptop!

## Cost & concurrency math: flat VPS vs. serverless at 10M requests/month

Compare a typical growing indie SaaS serving **10 million requests/month** (8M cached public reads + 2M authenticated API calls + continuous background outbox/cron loops):

| Cost component | Single VPS + Cloudflare Free/Pro | Serverless (Lambda + API Gateway + Queues + Cron) |
|---|---|---|
| **Static marketing & docs** | $0 (Cloudflare Pages, unlimited bandwidth) | $0–$20 (Pages / Vercel) |
| **Compute (10M req + always-on workers)** | **$12–$24/mo flat** (2–4 GB VPS) | ~$10–$45/mo (API Gateway + Lambda GB-s + SQS/EventBridge) |
| **Surprise bill risk from a bug / bot spike** | **$0** (bounded by VPS CPU + `503` shedding) | **Real** (unbounded recursive webhook loop or scraper can burn hundreds overnight) |
| **Local parity** | `cargo run` + local Postgres == prod | Emulators (`wrangler dev`, LocalStack) approximate cloud bindings |

*(Note: Cloudflare Workers' $5/month paid plan is genuinely cheap for pure stateless edge glue—up to 10M requests included—so the deciding factor for Workers vs. VPS is **stateful/always-on architecture**, not just the base $5 fee!)*

## The best of both worlds: hybrid edge + always-on VPS

You never have to pick one camp religiously. Our own workspace runs **both** where each shines:

```text
Static & edge-cacheable  ──► Cloudflare Pages + Edge Cache (404human.dev, docs, marketing)
Edge glue / redirects    ──► Cloudflare Rules / Workers (when pure stateless edge logic)
Stateful SaaS & workers  ──► Always-on VPS (Caddy + systemd + Rust + Neon/SQLite)
```

- **Cloudflare Pages** absorbs 100% of static blog, landing, and documentation traffic at global edge speed for $0 bandwidth (see [Cloudflare Pages vs Vercel](@/posts/cloudflare-pages-vs-vercel-static-sites.md)).
- **The VPS** never sees static asset load—it spends 100% of its CPU on real API writes, authenticated dashboards, and background workers (see our full [single-VPS self-hosting blueprint](@/posts/self-hosting-web-apps-vps-caddy-systemd-neon-cloudflare.md)).

## Minimal Cloudflare Worker example (where serverless genuinely shines)

To be concrete about when serverless *does* beat a VPS: lightweight stateless edge logic—like adding security headers, routing A/B experiments, verifying a signed webhook at the edge, or redirecting legacy paths in 2 milliseconds globally—fits a 20-line Cloudflare Worker with zero server maintenance:

```typescript
export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/old-docs/')) {
      return Response.redirect(`https://docs.example.com${url.pathname.slice(9)}`, 301);
    }
    return fetch(request);
  },
};
```

Keep stateless edge routing like that on Cloudflare Workers/Pages, and keep stateful APIs, database pools, schedulers, and background workers on your always-on VPS. That clean boundary avoids vendor lock-in while still giving visitors instant edge latency on every cacheable page and redirect.

## Quick self-check before choosing your host

Run these two checks to see whether your service actually needs serverless autoscaling or fits cleanly on one VPS:

```bash
# 1. Measure actual steady-state RSS of your compiled server binary under load
ps -o pid,rss,vsz,comm -p "$(pgrep -f my-server | head -n 1)"

# 2. Prove honest 503 overload shedding on your target VPS size before go-live
BASE_URL="http://127.0.0.1:8080" k6 run perf/overload-503.js
```

If your server stays under 100 MB RSS, handles 1,000+ req/s on 2 vCPUs, and sheds spikes cleanly with `503` + `Retry-After` ([1M-request k6 load testing guide](@/posts/load-testing-rust-axum-1m-requests-k6.md)), a single hardened VPS (with automated off-box backups and a tested restore drill) will carry you far further than most teams expect.

## Frequently asked questions

**When is a single VPS better than serverless (Cloudflare Workers or AWS Lambda)?**
A single VPS beats serverless whenever your app runs always-on background work (cron schedulers, transactional outbox workers, live SSE/WebSocket streams, persistent Postgres/SQLite connections) or when you want flat, predictable monthly billing with zero vendor lock-in.

**Why do serverless functions struggle with traditional PostgreSQL connections?**
Serverless platforms spin up dozens or hundreds of short-lived isolates/containers during traffic bursts. Because PostgreSQL spawns one OS process per connection, serverless backends rapidly hit `too many clients already` unless you add PgBouncer or an HTTP/WebSocket database proxy.

**Can a single $12/month VPS handle real production SaaS traffic?**
Yes—a single 2 GB VPS running a compiled Rust or Go server behind Cloudflare (caching static assets and public reads) comfortably handles thousands of requests per second and multiple side-by-side services without breaking a sweat.

**When should I still choose Cloudflare Workers or AWS Lambda over a VPS?**
Choose serverless for genuinely stateless request/response glue—edge auth/redirects, image resizing, webhook fan-out, bursty batch jobs, or apps that sit idle 99% of the week and need global edge latency without OS maintenance.
