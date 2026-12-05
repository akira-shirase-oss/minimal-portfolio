+++
title = "Building a stateless Streamable HTTP MCP server in Rust (with OAuth & scoped tools)"
description = "Complete Rust Axum Streamable HTTP MCP server guide: JSON-RPC dispatch, OAuth 2.1 PKCE discovery metadata, scoped tools, Cloudflare 1010, and curl tests."
date = 2026-12-05T12:30:00-05:00
updated = 2026-12-05

[taxonomies]
tags = ["rust", "ai", "security", "architecture"]

[extra]
seo_title = "Stateless Streamable HTTP MCP Server in Rust & Axum"
kind = "guide"
related = ["how-to-build-an-mcp-server", "securing-mcp-servers-for-ai-agents", "cloudflare-error-1010-mcp-oauth-browser-integrity-check"]

[[extra.faqs]]
q = "What is Streamable HTTP transport in MCP?"
a = "Streamable HTTP is the modern remote Model Context Protocol transport that replaces the older split HTTP+SSE pattern. Clients send JSON-RPC requests via HTTP POST to a single /mcp endpoint, and servers can answer directly with application/json (fully stateless) or stream progress via text/event-stream when needed."

[[extra.faqs]]
q = "Why prefer a stateless Streamable HTTP MCP server over sticky sessions?"
a = "A stateless POST /mcp handler scales behind any load balancer, survives zero-downtime restarts cleanly without dropping long-lived session maps, and authenticates every single tool call independently using its OAuth bearer token."

[[extra.faqs]]
q = "How should a remote MCP server authenticate clients like Claude?"
a = "Follow the MCP authorization spec using OAuth 2.1 with PKCE, publish /.well-known/oauth-protected-resource metadata, return WWW-Authenticate on 401 responses, and scope issued tokens strictly (for example, draft-only content permissions)."

[[extra.faqs]]
q = "What Cloudflare setting breaks remote MCP OAuth connections?"
a = "Cloudflare's Browser Integrity Check can reject non-browser MCP OAuth clients with Error 1010 (1010 Access Denied) on /.well-known/* or /mcp routes. Add a narrow Cloudflare WAF configuration rule for your MCP/OAuth paths while keeping rate limits and origin protections active."
+++

Early Model Context Protocol (MCP) tutorials assumed every server ran locally over `stdin`/`stdout` or held stateful SSE sessions in a process-local `HashMap`. The moment you deploy a remote MCP server for real users—behind Caddy, Cloudflare, and rolling restarts—sticky in-memory sessions turn into dropped tool calls and `404 Session not found` errors every time you ship a release.

**Streamable HTTP (stateless mode)** eliminates that fragility cleanly: one `POST /mcp` endpoint in Rust Axum, JSON-RPC 2.0 in, JSON-RPC 2.0 out, authenticated independently on every request via **OAuth 2.1 PKCE** bearer tokens.

This is the exact remote MCP design powering [Colophon CMS](@/colophon/_index.md) (`colophonapp.404human.dev/mcp`—read [running our CMS website on itself through MCP](@/posts/running-our-cms-website-on-itself-through-mcp.md)). Below is the full Rust Axum blueprint: OAuth discovery metadata, stateless JSON-RPC dispatch, strict tool argument validation, Cloudflare traps, and end-to-end `curl` tests.

## Streamable HTTP vs. Legacy SSE vs. STDIO MCP

| Transport | Best for | Survives server restarts? | Load-balancer & VPS friendly? |
|---|---|---|---|
| **STDIO** | Local developer CLIs (child process on same laptop) | N/A (local child process) | No |
| **Legacy HTTP + SSE** | Deprecated remote pattern (`GET /sse` + `POST /messages` with sticky memory map) | **No** (restart kills every active session) | Poor |
| **Streamable HTTP (stateless)** *(recommended for remote)* | Hosted SaaS, multi-tenant APIs, cloud agents | **Yes** (zero in-memory session state) | **Yes** — every `POST /mcp` is self-contained |

## Step 1: Publish OAuth 2.1 Protected Resource Metadata (`/.well-known/`)

Remote MCP hosts (such as Claude) discover your OAuth 2.1 PKCE endpoints automatically by inspecting `WWW-Authenticate` on a `401` response and fetching `/.well-known/oauth-protected-resource` (for the full PKCE code-challenge flow, see [OAuth PKCE explained with code](@/posts/oauth-pkce-explained-with-code.md)):

```rust
use axum::{routing::{get, post}, Json, Router};
use serde_json::{json, Value};

pub fn mcp_router(state: AppState) -> Router {
    Router::new()
        .route("/.well-known/oauth-protected-resource", get(oauth_resource_metadata))
        .route("/mcp", post(mcp_handler))
        .with_state(state)
}

async fn oauth_resource_metadata() -> Json<Value> {
    Json(json!({
        "resource": "https://colophonapp.example.com/mcp",
        "authorization_servers": ["https://colophonapp.example.com"],
        "scopes_supported": ["content:read", "draft:write"],
        "bearer_methods_supported": ["header"]
    }))
}
```

## Step 2: Stateless Rust Axum `POST /mcp` JSON-RPC dispatcher

Keep the protocol layer tiny and auditable: authenticate the bearer token on every request, handle notifications (`id: None`) with `202 Accepted`, and dispatch `initialize`, `tools/list`, and `tools/call`:

```rust
use axum::{
    extract::State,
    http::{header, HeaderMap, StatusCode},
    response::IntoResponse,
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Deserialize)]
pub struct JsonRpcRequest {
    pub jsonrpc: String,
    pub id: Option<Value>,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Serialize)]
pub struct JsonRpcResponse {
    pub jsonrpc: &'static str,
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<Value>,
}

pub async fn mcp_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<JsonRpcRequest>,
) -> impl IntoResponse {
    if req.jsonrpc != "2.0" {
        return (
            StatusCode::BAD_REQUEST,
            Json(err(req.id.unwrap_or(Value::Null), -32600, "Invalid JSON-RPC version")),
        )
            .into_response();
    }

    // 1. Verify OAuth 2.1 Bearer token & tenant/scope claims on EVERY call
    let caller = match verify_mcp_bearer(&state, &headers).await {
        Ok(c) => c,
        Err(_) => {
            return (
                StatusCode::UNAUTHORIZED,
                [(
                    header::WWW_AUTHENTICATE,
                    "Bearer resource_metadata=\"https://colophonapp.example.com/.well-known/oauth-protected-resource\"",
                )],
                Json(json!({ "error": "unauthorized" })),
            )
                .into_response();
        }
    };

    // JSON-RPC notifications (e.g. `notifications/initialized`) have no `id`
    let Some(id) = req.id else {
        return StatusCode::ACCEPTED.into_response();
    };

    let res = match req.method.as_str() {
        "initialize" => ok(
            id,
            json!({
                "protocolVersion": "2025-03-26",
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "colophon-mcp", "version": "0.1.0" }
            }),
        ),
        "ping" => ok(id, json!({})),
        "tools/list" => ok(id, json!({ "tools": scoped_tool_definitions(&caller) })),
        "tools/call" => dispatch_tool(&state, &caller, id, req.params).await,
        _ => err(id, -32601, "Method not found"),
    };

    (StatusCode::OK, Json(res)).into_response()
}

fn ok(id: Value, result: Value) -> JsonRpcResponse {
    JsonRpcResponse { jsonrpc: "2.0", id, result: Some(result), error: None }
}

fn err(id: Value, code: i32, message: &str) -> JsonRpcResponse {
    JsonRpcResponse {
        jsonrpc: "2.0",
        id,
        result: None,
        error: Some(json!({ "code": code, "message": message })),
    }
}
```

## Step 3: Scoped tool dispatch with typed `serde` validation & explicit `isError`

Never parse `arguments` with loose `params["slug"].as_str().unwrap_or("")`. Deserialize every tool's input into a strict `#[serde(deny_unknown_fields)]` struct, enforce caller scopes *again* inside `dispatch_tool` (see [securing MCP servers for AI agents](@/posts/securing-mcp-servers-for-ai-agents.md)), and return clear MCP tool errors (`isError: true`) when validation or lookups fail so the model self-corrects cleanly:

```rust
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateDraftArgs {
    collection: String,
    slug: String,
    title: String,
    markdown: String,
}

async fn dispatch_tool(
    state: &AppState,
    caller: &McpCaller,
    id: Value,
    params: Value,
) -> JsonRpcResponse {
    let tool_name = params.get("name").and_then(Value::as_str).unwrap_or("");
    let raw_args = params.get("arguments").cloned().unwrap_or(json!({}));

    if let Err(authz_err) = authorize_tool_call(caller, tool_name) {
        return ok(id, tool_error(format!("permission_denied: {authz_err:?}")));
    }

    match tool_name {
        "create_draft" => {
            let args: CreateDraftArgs = match serde_json::from_value(raw_args) {
                Ok(a) => a,
                Err(e) => return ok(id, tool_error(format!("invalid_arguments: {e}"))),
            };
            match state.cms.create_draft(caller.tenant_id, args).await {
                Ok(draft) => ok(
                    id,
                    json!({
                        "content": [{ "type": "text", "text": serde_json::to_string(&draft).unwrap() }],
                        "isError": false
                    }),
                ),
                Err(e) => ok(id, tool_error(format!("draft_failed: {e}"))),
            }
        }
        _ => err(id, -32601, "Unknown tool"),
    }
}

fn tool_error(msg: String) -> Value {
    json!({
        "content": [{ "type": "text", "text": msg }],
        "isError": true
    })
}
```

## Four production gotchas to handle before going live

1. **Cloudflare Error 1010 on OAuth / MCP routes:** Cloudflare's default Browser Integrity Check flags non-browser MCP clients and returns `1010 Access Denied` on `/.well-known/*` or `/mcp`! We hit and documented the narrow WAF rule fix in [Cloudflare Error 1010 on MCP OAuth](@/posts/cloudflare-error-1010-mcp-oauth-browser-integrity-check.md).
2. **Same Tower bounds as your REST API:** Wrap `/mcp` with `DefaultBodyLimit::max(256 * 1024)`, `TimeoutLayer`, and per-tenant rate limits so a looping agent cannot starve human users ([measured 600 req/s noisy-neighbor isolation](@/posts/noisy-agent-measured-isolation.md)).
3. **Keep tool schemas compact & byte-stable:** Bloated tool lists burn thousands of input tokens on every turn and break prompt caching—see our companion guide on [MCP server debugging & slashing context bloat](@/posts/mcp-server-debugging-stdio-stdout-bug-and-context-bloat.md).
4. **Database RLS stays active:** Pass `caller.tenant_id` into transaction-local `set_config('app.tenant_id', $1, true)` inside every DB call ([PostgreSQL RLS guide](@/posts/postgresql-row-level-security-multi-tenant-saas.md)).

## Verify your Streamable HTTP `/mcp` server end-to-end with `curl`

Run these three commands against your local or staging server before connecting Claude or Cursor:

```bash
# 1. Unauthenticated POST /mcp MUST return 401 + WWW-Authenticate metadata pointer
curl -sS -i -X POST https://colophonapp.example.com/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}'

# 2. Authenticated tools/list MUST return ONLY tools allowed for this token's scopes
curl -sS -X POST https://colophonapp.example.com/mcp \
  -H "Authorization: Bearer $MCP_DRAFT_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' | jq '.result.tools[].name'

# 3. Attempting a forbidden publish/delete tool with a draft token MUST fail cleanly
curl -sS -X POST https://colophonapp.example.com/mcp \
  -H "Authorization: Bearer $MCP_DRAFT_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"publish_entry","arguments":{}}}' | jq .
```

## Frequently asked questions

**What is Streamable HTTP transport in MCP?**
Streamable HTTP is the modern remote Model Context Protocol transport that replaces the older split HTTP+SSE pattern. Clients send JSON-RPC requests via HTTP `POST` to a single `/mcp` endpoint, and servers can answer directly with `application/json` (fully stateless) or stream progress via `text/event-stream` when needed.

**Why prefer a stateless Streamable HTTP MCP server over sticky sessions?**
A stateless `POST /mcp` handler scales behind any load balancer, survives zero-downtime restarts cleanly without dropping long-lived session maps, and authenticates every single tool call independently using its OAuth bearer token.

**How should a remote MCP server authenticate clients like Claude?**
Follow the MCP authorization spec using OAuth 2.1 with PKCE, publish `/.well-known/oauth-protected-resource` metadata, return `WWW-Authenticate` on `401` responses, and scope issued tokens strictly (for example, draft-only content permissions).

**What Cloudflare setting breaks remote MCP OAuth connections?**
Cloudflare's Browser Integrity Check can reject non-browser MCP OAuth clients with Error 1010 (`1010 Access Denied`) on `/.well-known/*` or `/mcp` routes. Add a narrow Cloudflare WAF configuration rule for your MCP/OAuth paths while keeping rate limits and origin protections active.
