+++
title = "Debugging MCP servers: the STDIO stdout bug & fixing MCP context bloat"
description = "Why local STDIO MCP servers crash silently from stdout logs, how to inspect JSON-RPC traffic, and how to slash MCP tool-schema context bloat and token costs."
date = 2026-12-05T12:35:00-05:00

[taxonomies]
tags = ["ai", "reliability", "architecture", "rust"]

[extra]
kind = "guide"
seo_title = "MCP Server Debugging: STDIO stdout Bug & Context Bloat"
related = ["how-to-build-an-mcp-server", "building-stateless-streamable-http-mcp-server-in-rust", "kv-cache-explained-long-prompts-ram-and-prompt-caching"]

[[extra.faqs]]
q = "Why does my local STDIO MCP server disconnect or fail silently right on startup?"
a = "The #1 cause is writing anything other than valid JSON-RPC frames to stdout—such as console.log(), Python print(), Rust println!(), or a library startup banner. In STDIO transport, stdout is the wire protocol itself; all logs must go strictly to stderr."

[[extra.faqs]]
q = "Why do MCP servers make Claude Code or Cursor slow and expensive?"
a = "Every connected MCP server injects all of its tool names, descriptions, and full JSON input schemas into the prompt upfront—before you even ask a question. Loading 60 verbose tools can burn 15,000-30,000 input tokens on every single turn and degrade tool selection accuracy."

[[extra.faqs]]
q = "How do you reduce MCP context bloat without losing functionality?"
a = "Keep each server focused on 5-10 high-leverage tools, write short unambiguous descriptions, avoid huge nested JSON schemas or long enum lists, truncate large tool responses to a strict byte cap, and enable only the MCP servers needed for the current project."

[[extra.faqs]]
q = "How do you test a local STDIO MCP server from the command line without an AI client?"
a = "Pipe a newline-delimited JSON-RPC initialize and tools/list payload directly into the server binary on stdin and verify that stdout emits strictly valid JSON lines while logs appear only on stderr."
+++

Two problems waste more developer hours with the Model Context Protocol than everything else combined:

1. **Your brand-new local STDIO MCP server crashes silently on connect** with a cryptic `Connection closed` or `Invalid JSON` error—even though it "worked fine" when you ran it in your terminal.
2. **You wire up four MCP servers and suddenly every chat turn costs 3× more, runs slower, and picks the wrong tool** because 70 tool definitions are eating 25,000 tokens before you even type `"hello"`.

Both bugs have clean, mechanical fixes. Here is how to debug STDIO MCP servers in 60 seconds and cut MCP context bloat by 70–80%.

## Bug #1: The STDIO `stdout` corruption trap

Over STDIO transport, the MCP host (Claude Code, Cursor, Claude Desktop) spawns your server as a child process and speaks **newline-delimited JSON-RPC 2.0 over `stdin` and `stdout`**.

The instant *anything* writes non-JSON text to `stdout`—a `console.log("Server ready!")`, Python `print(...)`, Rust `println!`, `dotenv` banner, or an unconfigured `tracing_subscriber`—the client's JSON parser blows up and drops the server immediately!

### Fix by language (route 100% of logs to `stderr`)

```rust
// Rust: force tracing output to stderr (default is stdout!)
tracing_subscriber::fmt()
    .with_writer(std::io::stderr)
    .with_ansi(false)
    .init();
```

```python
# Python: never call bare print(); log to sys.stderr
import sys, logging
logging.basicConfig(stream=sys.stderr, level=logging.INFO)
```

```javascript
// Node / TypeScript: console.log writes to stdout! Use console.error.
console.error('[mcp] server initialized');
```

### Test your STDIO server raw in 5 seconds (no AI client needed)

Send `initialize` and `tools/list` straight to `stdin`, split `stderr` to a file, and pipe `stdout` through `jq`—if `jq` fails, you have a `stdout` leak:

```bash
printf '%s\n%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"cli","version":"0.1"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | ./target/release/my-mcp-server 2>mcp-stderr.log | jq .
```

If `jq .` prints two clean JSON objects and `mcp-stderr.log` holds your startup logs, your STDIO framing is clean.

## Bug #2: MCP context bloat (and why 60 tools make agents dumber)

Every tool registered in `tools/list` is serialized into the model's system prompt on **every turn**. Connect GitHub MCP + Postgres MCP + Browser MCP + Linear MCP all at once, and 60–100 tool schemas easily consume **15,000–35,000 tokens** before the user asks a single question.

Worse than the token bill is **tool confusion**: as tool count climbs past ~15–20 overlapping tools (`get_issue`, `fetch_issue`, `search_issues`, `list_issues`), models pick wrong tools, invent parameters, and loop more often. (We saw a concrete version of schema traps in our [local Qwen tool-calling tests](@/posts/qwen-code-and-local-coding-agents-guide.md) where a rigid `enum` forced the model to make a wrong tool call.)

### Five rules that slash MCP token bloat

| Rule | Bloated anti-pattern | Clean, compact fix |
|---|---|---|
| **1. Consolidate CRUD into 5–8 coarse tools** | 28 separate micro-endpoints (`get_user_email`, `get_user_role`, ...) | 1 cohesive `get_resource(kind, id)` or 6 high-level domain actions |
| **2. Keep descriptions under 2 sentences** | 300-word marketing paragraphs in every tool description | 1 sentence on **when to call it** + 1 sentence on **what it returns/refuses** |
| **3. Never dump raw HTML or 500 DB rows into results** | Returning 180 KB JSON payload straight into chat history | Cap results (e.g., 20–50 rows / 16 KB max) + return `truncated: true, next_cursor` |
| **4. Scope MCP servers per project (`.mcp.json`)** | Enabling 8 global MCP servers for every repo | Put only that repo's 1–2 needed servers in project-local `.mcp.json` |
| **5. Keep tool definitions byte-stable across turns** | Dynamically reordering `tools/list` or embedding timestamps in descriptions | Stable tool order preserves [KV / prompt cache hits](@/posts/kv-cache-explained-long-prompts-ram-and-prompt-caching.md) and cuts latency |

## Bonus debugging checklist for remote & local MCP

- **Tool errors should help the model self-correct:** Return `isError: true` with a crisp, specific message (`"Unknown project_id 'foo'; call list_projects to see valid IDs"`) instead of silently returning `[]` or crashing the process.
- **Measure tool calls like production telemetry:** Track tool latency, error rate, and truncated payloads explicitly so you can see where agents stall (the principle behind our [AI Operations Layer](@/ai-operations-layer/_index.md) and [AI observability guide](@/posts/ai-observability-honest-telemetry.md)).
- **Moving from local STDIO to remote SaaS?** Switch to [stateless Streamable HTTP MCP in Rust](@/posts/building-stateless-streamable-http-mcp-server-in-rust.md) with OAuth 2.1 PKCE instead of wrapping STDIO over fragile tunnels.

## Frequently asked questions

**Why does my local STDIO MCP server disconnect or fail silently right on startup?**
The #1 cause is writing anything other than valid JSON-RPC frames to `stdout`—such as `console.log()`, Python `print()`, Rust `println!()`, or a library startup banner. In STDIO transport, `stdout` is the wire protocol itself; all logs must go strictly to `stderr`.

**Why do MCP servers make Claude Code or Cursor slow and expensive?**
Every connected MCP server injects all of its tool names, descriptions, and full JSON input schemas into the prompt upfront—before you even ask a question. Loading 60 verbose tools can burn 15,000–30,000 input tokens on every single turn and degrade tool selection accuracy.

**How do you reduce MCP context bloat without losing functionality?**
Keep each server focused on 5–10 high-leverage tools, write short unambiguous descriptions, avoid huge nested JSON schemas or long enum lists, truncate large tool responses to a strict byte cap, and enable only the MCP servers needed for the current project.

**How do you test a local STDIO MCP server from the command line without an AI client?**
Pipe a newline-delimited JSON-RPC `initialize` and `tools/list` payload directly into the server binary on `stdin` and verify that `stdout` emits strictly valid JSON lines while logs appear only on `stderr`.
