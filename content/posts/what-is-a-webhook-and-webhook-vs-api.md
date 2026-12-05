+++
title = "What is a webhook? Webhook vs API, retries, and real code"
description = "Plain-English engineering guide to webhooks: how webhooks work, webhook vs API polling, Slack incoming webhooks, HMAC signatures, and retry-safe handlers."
date = 2026-12-05T10:30:00-05:00

[taxonomies]
tags = ["architecture", "security", "reliability", "web"]

[extra]
kind = "guide"
seo_title = "What Is a Webhook? Webhook vs API, Examples & Retries"
related = ["webhook-security-best-practices", "stripe-idempotency-keys-and-retry-safety", "transactional-outbox-rust-postgresql"]

[[extra.faqs]]
q = "What is a webhook in simple terms?"
a = "A webhook is an automated HTTP POST request that one server sends to another server the moment an event happens—such as a payment succeeding, a GitHub commit landing, or a form being submitted. Instead of your app asking 'did anything change yet?' every few seconds, the provider pushes the update to your URL."

[[extra.faqs]]
q = "What is the difference between a webhook and an API?"
a = "With a regular REST API, your app initiates the request whenever it wants data or needs to perform an action (pull). With a webhook, the external service initiates an HTTP POST request to your endpoint when an event occurs (push). Most production systems use both: APIs for commands and queries, webhooks for event notifications."

[[extra.faqs]]
q = "How do you handle duplicate or failed webhook deliveries?"
a = "Return 2xx quickly (usually after storing the raw event in a database or queue), verify the HMAC signature before trusting the payload, and deduplicate by the provider's unique event ID inside a database transaction so retries never run your business logic twice."

[[extra.faqs]]
q = "How do Slack incoming webhooks work?"
a = "Slack incoming webhooks give you a secret HTTPS URL tied to a specific channel. Any script, CI pipeline, or backend service can post a JSON payload like {\"text\": \"Deploy finished\"} to that URL to send notifications automatically without managing OAuth user sessions."
+++

Imagine waiting for a package. You can walk to the front door every 30 seconds to check the porch (**polling an API**), or you can install a doorbell that rings once when the driver drops the box (**a webhook**).

A **webhook** is just a reverse HTTP call: you give another service a URL on your server (like `https://api.example.com/webhooks/payments`), and whenever a specific event occurs—a charge succeeds, a pull request merges, a build fails—that service sends an **HTTP `POST` request** with a JSON payload straight to your URL.

We built both sides of this contract across [Payment Sandbox](@/payment-sandbox/_index.md) (signed outbound payment webhooks fulfilled exactly once) and [Durable Runner](@/durable-runner/_index.md) (journaled delivery workers). Here is how webhooks actually work, when to choose a webhook vs. a regular API, and the exact pitfalls that break webhook handlers in production.

## Webhook vs. API at a glance

| Dimension | Regular REST API (Pull) | Webhook (Push) |
|---|---|---|
| **Who starts the HTTP request?** | Your application (client → provider) | The external provider (provider → your server) |
| **Best for** | Fetching current state, creating/updating records on demand | Reacting immediately to asynchronous events (payments, deploys, alerts) |
| **Traffic & cost** | Wastes requests when nothing changed (polling) | Zero traffic when idle; fires only on real events |
| **Local development** | Easy (`curl` or `localhost`) | Requires a tunnel or local replay harness because the provider must reach your URL |
| **Failure handling** | You see the error immediately and decide whether to retry | Provider retries on non-`2xx` responses—your endpoint **must** be idempotent |
| **Security model** | You send an API key or OAuth token in `Authorization` | You verify the provider's **HMAC signature** + timestamp on every incoming request |

In real apps, **webhooks and APIs work together**: you call Stripe's API to create a checkout session, and Stripe sends a webhook to tell your backend when the bank actually settled the funds.

## What an actual webhook request looks like

Nothing is magical about the wire format. A webhook is a normal HTTP `POST` with a signature header and a JSON event body:

```http
POST /webhooks/payments HTTP/1.1
Host: api.example.com
Content-Type: application/json
X-Webhook-Id: evt_01J9XK2M8P
X-Webhook-Timestamp: 1764948000
X-Webhook-Signature: t=1764948000,v1=8d9c4b2e1f...

{
  "id": "evt_01J9XK2M8P",
  "type": "payment.succeeded",
  "created_at": "2026-12-05T15:20:00Z",
  "data": {
    "payment_id": "pay_98421",
    "amount_cents": 4900,
    "currency": "USD"
  }
}
```

## Example 1: Outbound automation (Slack incoming webhooks)

The simplest webhook most developers send first is a **Slack incoming webhook** for deploy alerts, error notifications, or daily digests. Slack gives you a private channel URL, and your server or CI job sends one `POST`:

```bash
curl -sS -X POST "$SLACK_WEBHOOK_URL" \
  -H "Content-Type: application/json" \
  -d '{"text": "Deploy succeeded: colophon v0.1.0 (0 failed probes)"}'
```

Two rules even for simple Slack/Discord webhook automation:
- **Treat the URL as a secret.** Anyone who reads it from git history or CI logs can spam your channel.
- **Set a short timeout** (e.g., 3–5 seconds) and never let a slow chat notification block a user checkout or deploy step.

## Example 2: A production-safe webhook receiver

Most beginner webhook handlers break in three predictable ways: they forget signature checks, they do slow work before returning `200 OK` (causing the sender to time out and retry), or they process the same event twice when a retry arrives.

Here is the safe four-step pattern for any backend (shown in PostgreSQL + Rust/pseudo-handler flow):

1. **Read the raw request bytes** (do not re-serialize parsed JSON, or whitespace changes break the HMAC hash).
2. **Verify the HMAC-SHA256 signature in constant time** and reject timestamps older than ~5 minutes (see our full [webhook security best practices](@/posts/webhook-security-best-practices.md) guide).
3. **Record the provider's unique `event_id` atomically** before running side effects:

```sql
INSERT INTO processed_webhook_events (provider, event_id, received_at)
VALUES ($1, $2, now())
ON CONFLICT (provider, event_id) DO NOTHING
RETURNING event_id;
```

4. **Return `200 OK` fast.** If the `INSERT` returned `0` rows, you already processed that event—return `200 OK` immediately so the sender stops retrying. If processing takes more than a couple of seconds (PDF generation, sending emails, downstream HTTP calls), enqueue the verified payload into a [transactional outbox](@/posts/transactional-outbox-rust-postgresql.md) inside the same transaction and return `200 OK` right away.

## Five webhook traps that cause real outages

| Trap | What goes wrong | Concrete fix |
|---|---|---|
| **1. Slow work inside the HTTP handler** | Handler takes 12 s; sender times out at 5 s and retries 5 times | Persist the event + enqueue background job, return `200 OK` in < 200 ms |
| **2. No deduplication on `event_id`** | Network drops after your `COMMIT`, sender retries, customer gets 2 emails or 2 credits | `UNIQUE (provider, event_id)` inside the same transaction as your state update (see [idempotency keys](@/posts/stripe-idempotency-keys-and-retry-safety.md)) |
| **3. Blindly trusting out-of-order events** | `subscription.updated` arrives before `subscription.created` | Check event timestamps/versions or fetch authoritative state via the provider's API when order matters |
| **4. Missing SSRF protection on user-supplied webhook URLs** | If *your* app sends webhooks to URLs customers enter, an attacker enters `http://169.254.169.254` or `127.0.0.1` | Resolve DNS once, block private/loopback/link-local ranges, and connect to the validated IP (see [preventing webhook SSRF & DNS rebinding](@/posts/preventing-webhook-ssrf-in-rust-reqwest-dns-rebinding.md)) |
| **5. No reconciliation fallback** | Your server is down for 6 hours past the sender's retry window and silently misses events | Run a periodic reconciliation job against the provider's list API to catch missed events |

## When NOT to use a webhook

Skip webhooks and use a plain API (or Server-Sent Events) when:
- **You need the answer synchronously right now** to render the next UI screen.
- **The receiver cannot expose a public HTTPS endpoint** (e.g., an internal desktop app or browser tab — use [SSE or WebSockets](@/posts/sse-vs-websockets-vs-polling-live-dashboards.md) instead).
- **You control both services on the same database or broker** — a durable queue or transactional outbox is simpler and easier to debug than HTTP callbacks.

## Frequently asked questions

**What is a webhook in simple terms?**
A webhook is an automated HTTP `POST` request that one server sends to another server the moment an event happens—such as a payment succeeding, a GitHub commit landing, or a form being submitted. Instead of your app asking "did anything change yet?" every few seconds, the provider pushes the update to your URL.

**What is the difference between a webhook and an API?**
With a regular REST API, your app initiates the request whenever it wants data or needs to perform an action (pull). With a webhook, the external service initiates an HTTP `POST` request to your endpoint when an event occurs (push). Most production systems use both: APIs for commands and queries, webhooks for event notifications.

**How do you handle duplicate or failed webhook deliveries?**
Return `2xx` quickly (usually after storing the raw event in a database or queue), verify the HMAC signature before trusting the payload, and deduplicate by the provider's unique event ID inside a database transaction so retries never run your business logic twice.

**How do Slack incoming webhooks work?**
Slack incoming webhooks give you a secret HTTPS URL tied to a specific channel. Any script, CI pipeline, or backend service can post a JSON payload like `{"text": "Deploy finished"}` to that URL to send notifications automatically without managing OAuth user sessions.
