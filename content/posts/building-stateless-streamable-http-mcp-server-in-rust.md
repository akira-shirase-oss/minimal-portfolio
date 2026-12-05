+++
title = "Building a stateless Streamable HTTP MCP server in Rust (with OAuth & scoped tools)"
description = "How to build a production Streamable HTTP MCP server in Rust Axum: JSON-RPC dispatch, OAuth 2.1 PKCE bearer auth, draft-only scopes, and Cloudflare traps."
date = 2026-12-05T12:30:00-05:00

[taxonomies]
tags = ["rust", "ai", "security", "architecture"]

[extra]
kind = "guide"
seo_title = "Stateless Streamable HTTP MCP Server in Rust & Axum"
related = ["how-to-build-an-mcp-server", "running-our-cms-website-on-itself-through-mcp", "cloudflare-error-1010-mcp-oauth-browser-integrity-check"]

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

Early Model Context Protocol (MCP) tutorials assumed every server ran locally over `stdin`/`stdout` or held fragile, stateful SSE sessions in memory. The moment you deploy a remote MCP server for real users—behind Caddy, Cloudflare, and rolling restarts—sticky in-memory sessions turn into dropped tool calls and `404 Session not found` errors.

**Streamable HTTP (stateless mode)** fixes that cleanly: one `POST /mcp` endpoint in Rust Axum, JSON-RPC 2.0 in, JSON-RPC 2.0 out, authenticated on every request via **OAuth 2.1 PKCE** bearer tokens.

This is the exact architecture running our live remote MCP server on [Colophon CMS](@/colophon/_index.md) (`colophonapp.404human.dev/mcp`—see [running our CMS website on itself through MCP](@/posts/running-our-cms-website-on-itself-through-mcp.md)). Here is how to structure it cleanly in Rust.

## Streamable HTTP vs. Legacy SSE vs. STDIO MCP

| Transport | Best for | Survives server restarts? | Load-balancer friendly? |
|---|---|---|---|
| **STDIO** | Local developer CLIs (same laptop as Claude Code / Cursor) | N/A (child process) | No |
| **Legacy HTTP + SSE** | Deprecated remote pattern (2 endpoints, sticky memory state) | **No** (drops active session) | Poor |
| **Streamable HTTP (stateless)** *(recommended for remote)* | Hosted SaaS, multi-tenant APIs, cloud agents | **Yes** | **Yes** — every `POST /mcp` is self-contained |

## Minimal stateless Rust Axum `/mcp` dispatcher

You do not need heavy macro magic to understand or audit an MCP server. At its core, stateless Streamable HTTP is an authenticated Axum `POST` handler dispatching JSON-RPC 2.0 methods (`initialize`, `tools/list`, `tools/call`):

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
    // 1. Validate OAuth 2.1 Bearer token & tenant/role scopes on EVERY call
    let caller = match verify_mcp_bearer(&state, &headers).await {
        Ok(c) => c,
        Err(_) => {
            return (
                StatusCode::UNAUTHORIZED,
                [(
                    header::WWW_AUTHENTICATE,
                    "Bearer resource_metadata=\"https://app.example.com/.well-known/oauth-protected-resource\"",
                )],
                Json(json!({ "error": "unauthorized" })),
            )
                .into_response();
        }
    };

    // JSON-RPC notifications (no `id`) get 202 Accepted with empty body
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

## Five production details most MCP tutorials leave out

1. **Scope `tools/list` *and* `tools/call` to the caller's role:** Never rely on hiding a tool from `tools/list` as security! Enforce authorization inside `dispatch_tool` on every call—for example, giving AI agents **draft-only** scopes so an agent can create/update drafts but never publish live without a human (see [securing MCP servers for AI agents](@/posts/securing-mcp-servers-for-ai-agents.md)).
2. **Return `WWW-Authenticate` pointing to `/.well-known/oauth-protected-resource`:** Remote MCP clients (like Claude) rely on that header on `401` to discover your OAuth 2.1 PKCE endpoints automatically (see [OAuth PKCE explained](@/posts/oauth-pkce-explained-with-code.md)).
3. **Watch Cloudflare Error 1010 on remote OAuth / MCP endpoints:** Cloudflare's default Browser Integrity Check can block headless MCP OAuth handshakes with `1010 Access Denied`—we hit and documented this exact production issue in [Cloudflare Error 1010 on MCP OAuth](@/posts/cloudflare-error-1010-mcp-oauth-browser-integrity-check.md).
4. **Bound body size, timeouts, and per-tenant rate limits:** Apply the exact same Tower `DefaultBodyLimit`, `TimeoutLayer`, and per-tenant rate limits on `/mcp` as on your REST API so a looping agent cannot starve other tenants ([measured noisy-neighbor isolation](@/posts/noisy-agent-measured-isolation.md)).
5. **Keep tool schemas compact and errors explicit:** Return clear structured `isError: true` payloads (e.g., `entry_not_found`, `validation_failed`) rather than silent empty arrays—see our companion guide on [debugging STDIO MCP & fixing MCP context bloat](@/posts/mcp-server-debugging-stdio-stdout-bug-and-context-bloat.md).

## Frequently asked questions

**What is Streamable HTTP transport in MCP?**
Streamable HTTP is the modern remote Model Context Protocol transport that replaces the older split HTTP+SSE pattern. Clients send JSON-RPC requests via HTTP `POST` to a single `/mcp` endpoint, and servers can answer directly with `application/json` (fully stateless) or stream progress via `text/event-stream` when needed.

**Why prefer a stateless Streamable HTTP MCP server over sticky sessions?**
A stateless `POST /mcp` handler scales behind any load balancer, survives zero-downtime restarts cleanly without dropping long-lived session maps, and authenticates every single tool call independently using its OAuth bearer token.

**How should a remote MCP server authenticate clients like Claude?**
Follow the MCP authorization spec using OAuth 2.1 with PKCE, publish `/.well-known/oauth-protected-resource` metadata, return `WWW-Authenticate` on `401` responses, and scope issued tokens strictly (for example, draft-only content permissions).

**What Cloudflare setting breaks remote MCP OAuth connections?**
Cloudflare's Browser Integrity Check can reject non-browser MCP OAuth clients with Error 1010 (`1010 Access Denied`) on `/.well-known/*` or `/mcp` routes. Add a narrow Cloudflare WAF configuration rule for your MCP/OAuth paths while keeping rate limits and origin protections active.
