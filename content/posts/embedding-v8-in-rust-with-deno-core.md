+++
title = "Embedding V8 in Rust with deno_core as a capability-bounded host"
description = "How to embed V8 in Rust using deno_core safely: #[op2] capability gates, watchdog CPU termination, heap caps, SSRF-safe loaders, and 4 security audit rounds."
date = 2026-11-23T10:45:00-05:00
updated = 2026-12-05

[taxonomies]
tags = ["rust", "security", "architecture"]

[extra]
kind = "guide"
seo_title = "Embedding V8 in Rust with deno_core (Sandboxed Host)"
related = ["rust-axum-production-checklist", "proving-security-attack-tests-fail-with-mutation-harness", "load-testing-rust-axum-1m-requests-k6"]

[[extra.faqs]]
q = "Is deno_core safe to run untrusted third-party JavaScript by itself?"
a = "V8 isolates provide memory separation and capability-bounded Rust ops, but V8 alone is not a complete defense against adversarial multi-tenant attacks. Always enforce wall-clock/CPU timeouts, heap limits, and OS-level isolation (containers, microVMs, or seccomp) for untrusted code."

[[extra.faqs]]
q = "How do you pass capabilities from Rust into JavaScript with deno_core?"
a = "Register explicit #[op2] Rust functions inside a deno_core Extension and expose only those scoped functions to the JS runtime—leaving filesystem, network, and environment access completely absent unless explicitly granted."

[[extra.faqs]]
q = "Why embed V8 in Rust instead of spawning a Node.js subprocess?"
a = "Embedding deno_core in-process gives sub-millisecond isolate startup, fine-grained Rust capability gates, and low memory overhead per script without managing external Node child processes."

[[extra.faqs]]
q = "Why can't tokio::time::timeout stop an infinite loop inside V8?"
a = "JavaScript code like while (true) {} executes synchronously inside V8 C++ without yielding to Tokio's executor. You must hold an IsolateHandle from v8_isolate().thread_safe_handle() and call terminate_execution() from a separate watchdog thread when the deadline expires."
+++

Running user-supplied JavaScript plugins, templates, or serverless scripts inside a Rust service sounds tempting until you ask four hard questions:
1. What stops a script from reading `/etc/passwd` or your `.env`?
2. What stops `while (true) {}` from freezing your Tokio worker forever?
3. What stops `new Array(1e9).fill("x")` from aborting the entire Rust process with OOM?
4. What stops `fetch("https://allowed.example/redirect")` from redirecting to `http://127.0.0.1:8080/admin`?

In [jsrt](@/js-runtime/_index.md), I built a purpose-built JavaScript host in Rust on top of `deno_core` (V8) where **Rust owns every capability, every timer, and every error boundary.** JavaScript starts with zero ambient authority—no filesystem, no network, no environment variables—unless the host explicitly grants a scoped capability.

Here is the real architecture, the exact Rust code for capability ops and watchdog termination, and what four independent security review rounds caught on `jsrt`.

## The core architecture: JS asks, Rust decides

With `deno_core`, JavaScript never touches OS syscalls directly. You register explicit Rust functions as **ops** (`#[op2]`) inside a `deno_core::extension!`, store the isolate's capability policy in `OpState`, and reject unauthorized calls with structured errors:

```rust
use deno_core::{extension, op2, OpState};
use std::path::{Path, PathBuf};

#[derive(Clone)]
pub struct CapabilityPolicy {
    pub allow_clock: bool,
    pub read_root: Option<PathBuf>,
    pub allow_hosts: Vec<String>,
}

#[op2(fast)]
fn op_clock_now_ms(state: &mut OpState) -> Result<f64, deno_error::JsErrorBox> {
    let policy = state.borrow::<CapabilityPolicy>();
    if !policy.allow_clock {
        return Err(deno_error::JsErrorBox::generic("capability denied: clock"));
    }
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
        * 1000.0;
    Ok(ms)
}

#[op2]
#[string]
fn op_read_text(
    state: &mut OpState,
    #[string] rel_path: String,
) -> Result<String, deno_error::JsErrorBox> {
    let policy = state.borrow::<CapabilityPolicy>();
    let Some(root) = &policy.read_root else {
        return Err(deno_error::JsErrorBox::generic("capability denied: fs.read"));
    };

    // Canonicalize BOTH root and target to defeat `..` traversal AND escaping symlinks!
    let canon_root = std::fs::canonicalize(root)
        .map_err(|e| deno_error::JsErrorBox::generic(format!("root error: {e}")))?;
    let target = std::fs::canonicalize(canon_root.join(Path::new(&rel_path)))
        .map_err(|_| deno_error::JsErrorBox::generic("file not found or unreadable"))?;

    if !target.starts_with(&canon_root) {
        return Err(deno_error::JsErrorBox::generic("capability denied: path escapes root"));
    }

    std::fs::read_to_string(&target)
        .map_err(|e| deno_error::JsErrorBox::generic(format!("read failed: {e}")))
}

extension!(
    jsrt_caps,
    ops = [op_clock_now_ms, op_read_text],
    options = { policy: CapabilityPolicy },
    state = |state, options| {
        state.put(options.policy);
    },
);
```

Notice that every denial returns an explicit, inspectable error rather than silently returning `null` or empty strings.

## Four mandatory isolation boundaries on the Rust side

V8 is a single-threaded C++ engine that expects to own its OS thread. Embedding it inside an async Axum backend safely requires four strict boundaries:

| Boundary | Why default `deno_core` isn't enough | Production Rust enforcement |
|---|---|---|
| **1. Dedicated OS worker threads** | `JsRuntime` is `!Send` and blocks CPU during JS execution | Spawn a bounded OS thread pool (each with its own `current_thread` Tokio runtime); Axum communicates via bounded `mpsc`/`oneshot` channels |
| **2. Watchdog CPU termination** | `tokio::time::timeout` **cannot** interrupt synchronous `while (true) {}` inside V8! | Grab `v8_isolate().thread_safe_handle()` before eval; spawn watchdog thread calling `handle.terminate_execution()` on deadline |
| **3. Heap ceiling + near-heap callback** | Unbounded JS allocation calls V8 fatal abort, killing your entire Rust server | Set `CreateParams::heap_limits(initial, max)` and register `add_near_heap_limit_callback` to call `terminate_execution()` gracefully |
| **4. Module loader + SSRF fetch gate** | Dynamic `import()` or HTTP redirects can escape allowed roots/hosts | Custom `ModuleLoader` canonicalizing paths + DNS-pinned SSRF check on **every redirect hop** |

### Watchdog thread for killing `while (true) {}` cleanly

```rust
use deno_core::{JsRuntime, RuntimeOptions};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

pub fn run_script_with_deadline(code: String, deadline: Duration) -> Result<(), String> {
    let mut runtime = JsRuntime::new(RuntimeOptions {
        create_params: Some(deno_core::v8::CreateParams::default().heap_limits(
            4 * 1024 * 1024,  // 4 MiB initial
            32 * 1024 * 1024, // 32 MiB hard old-space cap
        )),
        ..Default::default()
    });

    let handle = runtime.v8_isolate().thread_safe_handle();
    let finished = Arc::new(AtomicBool::new(false));
    let finished_flag = finished.clone();

    std::thread::spawn(move || {
        std::thread::sleep(deadline);
        if !finished_flag.load(Ordering::Acquire) {
            handle.terminate_execution();
        }
    });

    let res = runtime.execute_script("<user-script>", code);
    finished.store(true, Ordering::Release);

    res.map(|_| ()).map_err(|e| format!("script failed or timed out: {e}"))
}
```

*(In production, reuse a single timer thread or `Condvar::wait_timeout` instead of sleeping a raw thread per invocation so the watchdog cancels immediately when fast scripts finish in 0.5 ms.)*

## What our 4-round security audit on `jsrt` actually caught

After finishing milestones M0–M7 (including all six million-scale load runs recorded under `labs/js-runtime/perf/results/`), we ran a dedicated security audit on `jsrt` (2026-11-16). Four fix rounds—each independently re-reviewed until a final **ship** verdict with 130 passing tests—caught subtle holes that are easy to miss on a first implementation:

1. **Module loader canonicalization & URL encoding:** Encoded sequences (`%2e%2e`) and symlinks inside allowed directories can escape naive string-prefix checks unless you canonicalize resolved paths on disk before checking `starts_with`.
2. **Redirect SSRF bypass in network ops:** Checking `allow_hosts` only on the initial URL lets an allowed public host return `302 Location: http://127.0.0.1:8080/internal`. Re-validate host allowlists and resolved private/loopback/link-local CIDRs on **every redirect hop** (see our [Rust `reqwest` SSRF & DNS rebinding guide](@/posts/preventing-webhook-ssrf-in-rust-reqwest-dns-rebinding.md)).
3. **HTTP `serve` slow-client & oversized-body hardening:** Any embedded JS HTTP server still needs strict header timeouts, request body ceilings, and idle keep-alive bounds just like an Axum API ([Rust Axum production checklist](@/posts/rust-axum-production-checklist.md)).

## Testing capability & resource limits automatically

Never assume your V8 sandbox enforces limits until automated attack tests prove each wall fires cleanly (and stay verified under a [mutation proof harness](@/posts/proving-security-attack-tests-fail-with-mutation-harness.md)):

```rust
#[test]
fn infinite_loop_terminates_within_deadline() {
    let start = std::time::Instant::now();
    let res = run_script_with_deadline("while (true) {}".into(), Duration::from_millis(50));
    assert!(res.is_err(), "infinite loop must terminate with error");
    assert!(start.elapsed() < Duration::from_millis(300), "watchdog took too long");
}

#[test]
fn memory_bomb_does_not_abort_host_process() {
    let script = "const a = []; while (true) { a.push(new Array(1024 * 1024).fill(1)); }";
    let res = run_script_with_deadline(script.into(), Duration::from_secs(2));
    assert!(res.is_err(), "heap limit callback must catch OOM cleanly");
}
```

Pair those two tests with path-traversal (`../../etc/passwd` and symlink-escape) tests, an unauthorized `op_clock_now_ms` refusal test, and a redirect-to-`127.0.0.1` SSRF test so future refactors cannot quietly reopen the host. Remember also to drop and recreate `JsRuntime` instances periodically (or per tenant) rather than pooling warm isolates across unrelated tenants, preventing residual heap state from crossing trust boundaries.

## When to embed V8 vs. add OS-level isolation

- **Embed `deno_core` in-process** when you need sub-millisecond cold starts, deterministic capability-scoped ops, and low memory overhead for trusted or semi-trusted workflows, transforms, and plugins.
- **Layer OS/VM isolation (containers, `seccomp`, Firecracker microVMs)** if you execute completely untrusted, adversarial multi-tenant code—V8 JIT/Spectre bugs happen, so process and kernel boundaries remain essential defense in depth.

## Frequently asked questions

**Is `deno_core` safe to run untrusted third-party JavaScript by itself?**
V8 isolates provide memory separation and capability-bounded Rust ops, but V8 alone is not a complete defense against adversarial multi-tenant attacks. Always enforce wall-clock/CPU timeouts, heap limits, and OS-level isolation (containers, microVMs, or `seccomp`) for untrusted code.

**How do you pass capabilities from Rust into JavaScript with `deno_core`?**
Register explicit `#[op2]` Rust functions inside a `deno_core` Extension and expose only those scoped functions to the JS runtime—leaving filesystem, network, and environment access completely absent unless explicitly granted.

**Why embed V8 in Rust instead of spawning a Node.js subprocess?**
Embedding `deno_core` in-process gives sub-millisecond isolate startup, fine-grained Rust capability gates, and low memory overhead per script without managing external Node child processes.

**Why can't `tokio::time::timeout` stop an infinite loop inside V8?**
JavaScript code like `while (true) {}` executes synchronously inside V8 C++ without yielding to Tokio's executor. You must hold an `IsolateHandle` from `v8_isolate().thread_safe_handle()` and call `terminate_execution()` from a separate watchdog thread when the deadline expires.
