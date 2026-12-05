+++
title = "Load-testing a Rust Axum service to 1,000,000 requests with k6"
description = "How to run 1,000,000-request k6 load and overload tests on Rust Axum: why laptop benchmarks lie, fixed thresholds, 503 load-shedding, and keep-alive traps."
date = 2026-11-23T10:30:00-05:00
updated = 2026-12-05

[taxonomies]
tags = ["rust", "reliability", "architecture"]

[extra]
seo_title = "Load Testing Rust Axum to 1M Requests With k6"
kind = "guide"
related = ["rust-axum-production-checklist", "hyper-header-read-timeout-kills-idle-keep-alive", "noisy-agent-measured-isolation"]

[[extra.faqs]]
q = "Why isn't a 5-second wrk or ab benchmark enough for a Rust Axum server?"
a = "A 5-second burst never surfaces slow memory leaks, SQLx connection pool starvation, ephemeral port exhaustion, hyper idle keep-alive resets, or whether overload returns honest 503 responses instead of TCP resets. Running 1,000,000+ sustained requests plus an explicit overload scenario exposes those failure modes."

[[extra.faqs]]
q = "Why does k6 report status 0 or readLoopPeekFailLocked against a Rust Axum server?"
a = "Go's HTTP client inside k6 pools idle keep-alive connections for 90 seconds by default. If hyper's 30-second header_read_timeout closes an idle socket first, k6 hits a race when reusing it and logs status 0 / readLoopPeekFailLocked. Align idle timeouts so the client/proxy closes idle sockets before the server."

[[extra.faqs]]
q = "What should a Rust Axum service return during a k6 overload test?"
a = "Return HTTP 503 Service Unavailable with a Retry-After header and machine-readable JSON code (like at_capacity)—never drop TCP sockets, return EOF, or OOM. That way clients can tell controlled backpressure apart from a server crash."

[[extra.faqs]]
q = "Can laptop k6 load numbers be used as production capacity?"
a = "No. On a laptop, k6 and Axum compete for the same CPU cores, loopback stack, and thermal budget. Treat laptop numbers strictly as regression baselines (recorded with uptime, machine spec, and commit hash) and measure true capacity from a separate load-generator host against your real VPS."
+++

A 5-second `wrk` run on a developer laptop will happily tell you your Rust Axum server does 80,000 requests per second. It will not tell you that your `sqlx` connection pool deadlocks at minute four, that memory climbs steadily until the OOM killer fires, or that overload replies with broken TCP sockets instead of `503 Service Unavailable`.

Across this workspace, every service that handles traffic follows one hard engineering standard: **full load runs are at least 1,000,000 requests** (or the equivalent unit—checks, op calls, or jobs), results are committed under `perf/results/` with the machine spec, load average, and exact commit hash, and **pass/fail thresholds are fixed before the run**—never lowered afterward to make a red run look green.

Here is how to design real `k6` load and overload suites for Rust Axum, avoid the subtle `k6` + `hyper` traps we hit, and record results you can actually defend.

## The three load regimes every Rust service needs

| Regime | Goal | Target volume | What counts as PASS |
|---|---|---|---|
| **1. Sustained steady state** | Catch memory leaks, pool exhaustion, GC/alloc drift, and FD leaks | **1,000,000 requests** | `http_req_failed == 0`, stable p95/p99 latency, flat RSS memory, zero status `0` |
| **2. Overload / saturation** | Prove admission control degrades gracefully past capacity | Push `2×–4×` past concurrency cap | Explicit **`503` + `Retry-After`** refusals, zero TCP resets / `EOF`, healthy `200` recovery immediately after spike |
| **3. Failure under load** | Prove crash & dependency resilience under live traffic | Active steady load + `kill -9` / DB stall / deploy reload | Bounded error window, zero lost acknowledged writes, automatic recovery |

In [Durable Runner](@/durable-runner/_index.md), our laptop sustained gate passed **1,000,000 of 1,000,000 accepted submits**, while a CI runner sustained run missed its throughput floor on a noisy shared machine—and we committed *both* results under `perf/results/` as evidence rather than hiding the miss.

## Scenario 1: Sustained 1,000,000-request `k6` script with fixed thresholds

Always pin your thresholds in source control *before* running the test:

```javascript
// perf/sustained-1m.js
import http from "k6/http";
import { check } from "k6";

export const options = {
  scenarios: {
    sustained_1m: {
      executor: "shared-iterations",
      vus: 64,
      iterations: 1_000_000,
      maxDuration: "30m",
    },
  },
  thresholds: {
    // Zero unexpected 5xx, timeouts, or TCP resets (status 0)
    http_req_failed: ["rate==0"],
    checks: ["rate==1.0"],
    http_req_duration: ["p(95)<25", "p(99)<80"],
  },
};

export default function () {
  const res = http.get(`${__ENV.BASE_URL}/api/v1/healthz`, {
    headers: { Connection: "keep-alive" },
    timeout: "5s",
  });
  check(res, {
    "status is 200": (r) => r.status === 200,
  });
}
```

## Scenario 2: Overload & honest `503` load-shedding script

A happy-path script never tests your admission semaphore! Push concurrency intentionally past your server's configured limit and assert that **every** single response is either a valid `200`/`202` *or* an explicit `503` carrying `Retry-After`—with **zero** status-`0` TCP drops:

```javascript
// perf/overload-503.js
import http from "k6/http";
import { check } from "k6";
import { Counter } from "k6/metrics";

const droppedTcp = new Counter("dropped_tcp_status_0");
const cleanShed = new Counter("clean_503_with_retry_after");

export const options = {
  scenarios: {
    overload_burst: {
      executor: "constant-vus",
      vus: 256,
      duration: "60s",
    },
  },
  thresholds: {
    // A TCP reset / EOF is NEVER an honest refusal!
    dropped_tcp_status_0: ["count==0"],
    clean_503_with_retry_after: ["count>0"],
    checks: ["rate==1.0"],
  },
};

export default function () {
  const res = http.post(
    `${__ENV.BASE_URL}/api/v1/jobs`,
    JSON.stringify({ kind: "noop" }),
    { headers: { "Content-Type": "application/json" }, timeout: "5s" }
  );

  if (res.status === 0) droppedTcp.add(1);
  if (res.status === 503 && res.headers["Retry-After"]) cleanShed.add(1);

  check(res, {
    "either accepted (202) or clean 503 with Retry-After": (r) =>
      r.status === 202 || (r.status === 503 && Boolean(r.headers["Retry-After"])),
  });
}
```

## Three `k6` + Rust Axum traps that ruin load runs

### 1. The `hyper` idle keep-alive race (`readLoopPeekFailLocked`, status `0`)
We hit this exact mystery in [Payment Sandbox](@/payment-sandbox/_index.md): `k6` randomly logged `status 0` and `readLoopPeekFailLocked` on idle reused connections. Because `hyper`'s default `header_read_timeout` (30 s) closes idle keep-alive sockets *before* `k6`/Go's default 90 s idle pool timeout expires, `k6` occasionally writes a request into a socket `hyper` just closed!

Fix it by keeping your proxy's and load generator's idle keep-alive timeout strictly below the server's idle bound (full breakdown in [why `hyper`'s `header_read_timeout` kills idle keep-alive connections](@/posts/hyper-header-read-timeout-kills-idle-keep-alive.md)).

### 2. Running `debug` builds or forgetting `ulimit -n`
- Never benchmark `cargo run` (unoptimized debug builds are 10×–30× slower than `cargo build --release`!).
- Raise open file descriptors (`ulimit -n 65536`) in both your server shell (`LimitNOFILE=65536` in [systemd](@/posts/bulletproof-systemd-unit-files-for-web-services.md)) and your `k6` shell, or high-VU runs fail with `EMFILE: too many open files`.

### 3. Why laptop numbers lie (and how to record them honestly)
On a laptop, browsers, editors, thermal throttling, `k6`, and Axum all share one CPU and loopback stack. Always capture machine state right beside the `k6` summary JSON so nobody mistakes a laptop observation for droplet production capacity:

```bash
#!/usr/bin/env bash
set -euo pipefail

COMMIT=$(git rev-parse --short HEAD)
OUT="perf/results/$(date -u +%Y%m%dT%H%M%SZ)-${COMMIT}"
mkdir -p "$OUT"

# Record machine context & quietness before running
{
  echo "commit=$COMMIT"
  echo "uptime=$(uptime)"
  echo "uname=$(uname -a)"
} > "$OUT/env.txt"

BASE_URL="http://127.0.0.1:8080" \
  k6 run --summary-export="$OUT/summary.json" perf/sustained-1m.js | tee "$OUT/run.log"
```

Always re-run your load suite **after** adding security hardening (rate limits, body limits, Argon2 semaphores, slow-client timeouts)—hardening changes hot paths, and only measurements on the shipped binary count (see [Rust Axum production checklist](@/posts/rust-axum-production-checklist.md) and [measuring noisy-neighbor isolation under 600 req/s](@/posts/noisy-agent-measured-isolation.md)).

## Reading a `k6` result summary like a systems engineer

When reviewing `summary.json` after a 1,000,000-request run, ignore raw average latency (`avg`) and inspect four exact fields:

| Metric in `k6` | Healthy signal | Warning sign to investigate immediately |
|---|---|---|
| **`http_req_failed`** | `0.00%` (steady state) | Any non-zero rate (`> 0%`): check whether it was `5xx` or status `0` TCP drops |
| **`http_req_duration` `p(95)` / `p(99)`** | Flat from minute 1 through minute 10 | Steady upward drift means a pool bottleneck, lock contention, or growing heap |
| **`http_req_waiting` (TTFB) vs. `http_req_connecting`** | `connecting` near `0 ms` (keep-alive reused) | High `connecting` means connections aren't being reused—fix `Connection: keep-alive` or pool caps |
| **Server RSS before vs. after 1M requests** | Flat after initial warmup | Monotonic RSS climb means an unbounded in-memory cache, leaked map, or stalled task |

## Frequently asked questions

**Why isn't a 5-second `wrk` or `ab` benchmark enough for a Rust Axum server?**
A 5-second burst never surfaces slow memory leaks, `sqlx` connection pool starvation, ephemeral port exhaustion, `hyper` idle keep-alive resets, or whether overload returns honest `503` responses instead of TCP resets. Running 1,000,000+ sustained requests plus an explicit overload scenario exposes those failure modes.

**Why does `k6` report status `0` or `readLoopPeekFailLocked` against a Rust Axum server?**
Go's HTTP client inside `k6` pools idle keep-alive connections for 90 seconds by default. If `hyper`'s 30-second `header_read_timeout` closes an idle socket first, `k6` hits a race when reusing it and logs status `0` / `readLoopPeekFailLocked`. Align idle timeouts so the client/proxy closes idle sockets before the server.

**What should a Rust Axum service return during a `k6` overload test?**
Return HTTP `503 Service Unavailable` with a `Retry-After` header and machine-readable JSON code (like `at_capacity`)—never drop TCP sockets, return `EOF`, or OOM. That way clients can tell controlled backpressure apart from a server crash.

**Can laptop `k6` load numbers be used as production capacity?**
No. On a laptop, `k6` and Axum compete for the same CPU cores, loopback stack, and thermal budget. Treat laptop numbers strictly as regression baselines (recorded with `uptime`, machine spec, and commit hash) and measure true capacity from a separate load-generator host against your real VPS.
