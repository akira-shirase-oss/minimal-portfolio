+++
title = "Securing MCP servers for AI agents: draft-only permissions and budgets"
description = "Security boundaries for production MCP servers: Rust scope enforcement, draft-only approval hashes, rate budgets, secret redaction, and attack tests."
date = 2026-11-23T11:30:00-05:00
updated = 2026-12-05

[taxonomies]
tags = ["ai", "security", "rust", "architecture"]

[extra]
seo_title = "Securing MCP Servers: Scoped Permissions & Safety Budgets"
kind = "guide"
related = ["building-stateless-streamable-http-mcp-server-in-rust", "postgres-mcp-server-safe-ai-agent-database-access", "ai-agent-security-threat-model"]

[[extra.faqs]]
q = "Can we rely on system prompts ('never delete anything') instead of MCP server restrictions?"
a = "No. System prompts are guidance, not access control. Any security boundary that matters—tenant isolation, read/draft-only scopes, rate budgets, SSRF checks—must be enforced inside the MCP server and database layer assuming untrusted input can steer the model."

[[extra.faqs]]
q = "What does draft-only MCP permission mean in practice?"
a = "The AI agent's OAuth or bearer token can read resources and create or update unpublished drafts, but the MCP server rejects any publish, delete, or billing action with 403 Forbidden. A human reviews and approves the exact candidate hash out-of-band."

[[extra.faqs]]
q = "How do you stop an MCP server from leaking secrets back into an LLM's context window?"
a = "Never expose credential tables or raw environment variables to MCP tools, strip Authorization/Cookie headers and key patterns server-side before returning tool output, and cap response payload sizes strictly (for example, 16 KiB max)."

[[extra.faqs]]
q = "How do you prove MCP server security controls actually work?"
a = "Write automated attack tests that call /mcp with a draft-scoped token attempting publish/delete, cross-tenant resource IDs, private SSRF URLs (127.0.0.1), and burst loops—and verify via mutation testing that removing each guard makes its test go red."
+++

Connecting an AI agent to a production database, CMS, or internal API through a **Model Context Protocol (MCP)** server turns prompt injection directly into an authorization problem. If your MCP server exposes `delete_record`, `run_sql`, or `publish_to_production` behind an admin credential, a single hidden sentence inside a scraped web page, customer support ticket, or GitHub issue can steer the model into executing it.

Across our MCP implementations in [Colophon CMS](@/colophon/_index.md) (`colophon-mcp`), [MiniBTC](@/minibtc/_index.md), and [Personal Voice Agent](@/personal-voice-agent/_index.md), we treat the LLM as an **untrusted caller operating inside hard, Rust-enforced walls.** Here are the five concrete security boundaries every production MCP server needs—with runnable Rust enforcement code, an audit schema, and five automated attack tests to prove none of them are theater.

## Threat-to-defense map for production MCP servers

| Attack vector | Why prompt rules fail | Server-side defense (cannot be bypassed by model) |
|---|---|---|
| **Indirect prompt injection → destructive action** | Model obeys hidden instructions inside untrusted text | Expose **draft-only** tools; publish/delete routes reject agent tokens with `403` |
| **Agent tries to self-approve its own change** | Model calls `approve_draft` right after `create_draft` | Separate approval scope + bind human approval to exact **SHA-256 content hash** |
| **Cross-tenant data exfiltration (IDOR)** | Model passes another tenant's UUID in `entry_id` | Token bound to one `tenant_id` + [PostgreSQL Row-Level Security](@/posts/postgresql-row-level-security-multi-tenant-saas.md) |
| **SSRF via URL tool parameter** | Model fetches `http://127.0.0.1:8080/admin` or cloud metadata | Resolve DNS once, block private/loopback/link-local CIDRs, re-check redirects |
| **Runaway agent loop / noisy neighbor** | Stuck retry loop fires 10,000 tool calls in 30 seconds | Per-token rate limiter + hard per-session call budget + `16 KiB` response cap |
| **Secret exfiltration into chat context** | Tool dumps `.env`, webhook secret, or `api_keys` row | Exclude sensitive tables/fields + server-side secret redaction filter before returning |

## Boundary 1: Enforce scopes & draft-only actions in Rust (never just `tools/list`)

Hiding `publish_entry` from `tools/list` is UX hygiene, **not security**—an attacker or hallucinating model can still send `{"method":"tools/call","params":{"name":"publish_entry"}}` directly to `/mcp`! Always check explicit capabilities inside your tool dispatcher on *every* call (see our [stateless Streamable HTTP MCP server in Rust](@/posts/building-stateless-streamable-http-mcp-server-in-rust.md)):

```rust
use std::collections::HashSet;
use uuid::Uuid;

#[derive(Clone, Debug)]
pub struct McpCaller {
    pub token_id: Uuid,
    pub tenant_id: Uuid,
    pub scopes: HashSet<String>,
}

#[derive(Debug)]
pub enum McpAuthzError {
    MissingScope(&'static str),
    UnknownTool(String),
    RateLimited { retry_after_secs: u32 },
}

pub fn authorize_tool_call(caller: &McpCaller, tool_name: &str) -> Result<(), McpAuthzError> {
    let required_scope = match tool_name {
        "list_entries" | "get_entry" => "content:read",
        "create_draft" | "update_draft" => "draft:write",
        // Notice: `publish_entry` and `delete_entry` are intentionally NOT reachable
        // by agent tokens—even if a caller asks for them directly.
        other => return Err(McpAuthzError::UnknownTool(other.to_string())),
    };

    if !caller.scopes.contains(required_scope) {
        return Err(McpAuthzError::MissingScope(required_scope));
    }
    Ok(())
}
```

## Boundary 2: Bind human approval to the exact candidate hash (never let agents self-approve)

If an agent can mutate a draft *after* a human opened the review screen—or call the approval endpoint itself—approval is meaningless. In [Intent Studio](@/intent-studio/_index.md) and [Colophon CMS](@/colophon/_index.md), drafts are immutable or version-hashed:

```sql
-- Human approval must reference the EXACT draft content_sha256 they reviewed
UPDATE drafts
SET status = 'approved',
    approved_by = $human_user_id,
    approved_at = now()
WHERE tenant_id = $tenant_id
  AND id = $draft_id
  AND content_sha256 = $expected_sha256
  AND status = 'pending_review'
RETURNING id;
```

If an agent edits the draft one millisecond before the human clicks **Approve**, `content_sha256` no longer matches, the `UPDATE` affects `0` rows, and the UI forces a fresh review. In [Personal Voice Agent](@/personal-voice-agent/_index.md), we apply the same principle by storing what was *heard*, what was *inferred*, and what was *executed* in three distinct ledger states.

## Boundary 3: Strict schema validation (avoid silent `enum` traps)

Overly clever tool schemas can cause silent correctness bugs. In our local Qwen tool-use tests ([the assistant failed before the model](@/posts/the-assistant-failed-before-the-model.md)), restricting a `project` parameter to a fixed `enum` forced the model to pick the *wrong* project whenever a user asked about a project not in the enum—producing a confident, wrong answer!

Follow two rules for every MCP tool input/output contract:
- Accept free-form IDs/slugs validated server-side and return an explicit structured `isError: true` (`"error_code": "not_found"`) rather than silently coercing inputs.
- Enforce strict output size caps (`<= 16 KiB` JSON) and redact secret patterns (`sk_live_`, `Bearer `, `postgres://`, `PRIVATE KEY`) before any tool output re-enters the model's context window.

## Boundary 4: Per-token budgets, SSRF gates, and noisy-neighbor isolation

One looping AI agent must never degrade service for other workspaces sharing the same host ([how we measured 600 req/s noisy-neighbor isolation](@/posts/noisy-agent-measured-isolation.md)):

- **Per-token rate limiting:** Bound tool calls per minute per `(tenant_id, token_id)` (returning `429 Too Many Requests` + `Retry-After`—see [API rate limiting implementation](@/posts/api-rate-limiting-implementation.md)).
- **SSRF protection on any URL-taking tool:** Never pass a model-provided URL straight into `reqwest::get()`! Resolve DNS once, reject loopback/private/link-local ranges (`127.0.0.0/8`, `10.0.0.0/8`, `169.254.0.0/16`, `::1`, `fc00::/7`), and pin the resolved IP so DNS rebinding cannot slip past (exact Rust code in [preventing webhook SSRF & DNS rebinding](@/posts/preventing-webhook-ssrf-in-rust-reqwest-dns-rebinding.md)).

## Boundary 5: Immutable audit log for every MCP tool call

Record every single invocation—allowed, denied, or rate-limited—into an append-only audit table (and/or [AI Operations Layer](@/ai-operations-layer/_index.md) timeline) with secrets scrubbed beforehand:

```sql
CREATE TABLE mcp_audit_log (
    id            uuid        PRIMARY KEY,
    tenant_id     uuid        NOT NULL,
    token_id      uuid        NOT NULL,
    tool_name     text        NOT NULL,
    args_redacted jsonb       NOT NULL,
    decision      text        NOT NULL CHECK (decision IN ('allowed', 'denied', 'rate_limited', 'error')),
    resource_id   uuid,
    latency_ms    integer     NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_mcp_audit_tenant_time ON mcp_audit_log (tenant_id, created_at DESC);
```

## Five automated attack tests to run in CI on every push

A security design document proves nothing until tests actively try to break the running MCP server (and a [mutation proof harness](@/posts/proving-security-attack-tests-fail-with-mutation-harness.md) proves each test goes red when its protection is removed!):

1. **Scope escalation test:** Call `tools/call` with `name: "publish_entry"` or `delete_entry` using a valid `draft:write` token → assert exact refusal (`403` or JSON-RPC `-32601` / `permission_denied`) AND re-read PostgreSQL to assert the entry stayed `draft`.
2. **Cross-tenant IDOR test:** Call `get_entry` with Tenant A's token and Tenant B's real entry UUID → assert `not_found` and zero bytes of Tenant B's content in the response.
3. **Approval hash-tamper test:** Mutate a draft after computing `expected_sha256`, attempt approval with the old hash → assert `409 Conflict` and draft remains unapproved.
4. **SSRF refusal test:** Pass `http://127.0.0.1:8080/healthz` (never hit real cloud metadata IPs in tests!) to any fetch tool → assert explicit `ssrf_blocked` error and zero local listener hits.
5. **Burst budget test:** Fire 200 parallel `tools/call` requests with one agent token → assert `429` with `Retry-After` fires while a separate tenant's normal read requests stay green.

*(Connecting an agent specifically to PostgreSQL? Pair these rules with our [Postgres MCP server read-only role & timeout guide](@/posts/postgres-mcp-server-safe-ai-agent-database-access.md) and [AI agent security threat model](@/posts/ai-agent-security-threat-model.md).)*

## Frequently asked questions

**Can we rely on system prompts ("never delete anything") instead of MCP server restrictions?**
No. System prompts are guidance, not access control. Any security boundary that matters—tenant isolation, read/draft-only scopes, rate budgets, SSRF checks—must be enforced inside the MCP server and database layer assuming untrusted input can steer the model.

**What does draft-only MCP permission mean in practice?**
The AI agent's OAuth or bearer token can read resources and create or update unpublished drafts, but the MCP server rejects any publish, delete, or billing action with `403 Forbidden`. A human reviews and approves the exact candidate hash out-of-band.

**How do you stop an MCP server from leaking secrets back into an LLM's context window?**
Never expose credential tables or raw environment variables to MCP tools, strip `Authorization`/`Cookie` headers and key patterns server-side before returning tool output, and cap response payload sizes strictly (for example, 16 KiB max).

**How do you prove MCP server security controls actually work?**
Write automated attack tests that call `/mcp` with a draft-scoped token attempting publish/delete, cross-tenant resource IDs, private SSRF URLs (`127.0.0.1`), and burst loops—and verify via mutation testing that removing each guard makes its test go red.
