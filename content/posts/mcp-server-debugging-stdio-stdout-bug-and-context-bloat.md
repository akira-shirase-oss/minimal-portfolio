+++
title = "Debugging MCP servers: the STDIO stdout bug & fixing MCP context bloat"
description = "Why local STDIO MCP servers crash silently from stdout logs, JSON-RPC wire proxy debugging, measuring tool-schema token bloat, and project-scoped .mcp.json."
date = 2026-12-05T12:35:00-05:00
updated = 2026-12-05

[taxonomies]
tags = ["ai", "reliability", "architecture", "rust"]

[extra]
seo_title = "MCP Server Hangs or Fails JSON Parse: STDIO stdout Fix"
kind = "guide"
related = ["how-to-build-an-mcp-server", "building-stateless-streamable-http-mcp-server-in-rust", "kv-cache-explained-long-prompts-ram-and-prompt-caching"]

[[extra.faqs]]
q = "Why does my local STDIO MCP server disconnect or fail silently right on startup?"
a = "The #1 cause is writing anything other than valid JSON-RPC frames to stdout—such as console.log(), Python print(), Rust println!(), or a library startup banner. In STDIO transport, stdout is the wire protocol itself; all logs must go strictly to stderr."

[[extra.faqs]]
q = "Why do MCP servers make Claude Code or Cursor slow and expensive?"
a = "Every connected MCP server injects all of its tool names, descriptions, and full JSON input schemas into the prompt upfront—before you even ask a question. Loading 60 verbose tools can burn 15,000-30,000 input tokens on every single turn and degrade tool selection accuracy."

[[extra.faqs]]
q = "How do you reduce MCP context bloat without losing functionality?"
a = "Keep each server focused on 5-10 high-leverage tools, write short unambiguous descriptions, avoid huge nested JSON schemas or long enum lists, truncate large tool responses to a strict byte cap, and enable only the MCP servers needed for the current project via project-local .mcp.json."

[[extra.faqs]]
q = "How do you test a local STDIO MCP server from the command line without an AI client?"
a = "Pipe a newline-delimited JSON-RPC initialize and tools/list payload directly into the server binary on stdin and verify that stdout emits strictly valid JSON lines while logs appear only on stderr."
+++

Two problems waste more engineering hours with the Model Context Protocol than everything else combined:

1. **Your brand-new local STDIO MCP server crashes silently on connect** with `Connection closed` or `Invalid JSON`—even though running it directly in your terminal looked completely normal.
2. **You wire up four MCP servers and suddenly every chat turn costs 3× more, slows down, and calls the wrong tool** because 70 tool definitions are burning 25,000 input tokens before you even type `"hello"`.

Both problems are completely mechanical—and both take under ten minutes to diagnose and fix once you know how to inspect the raw wire stream and budget your tool schemas. Here is the exact debugging toolkit and context-budget playbook we apply across our MCP servers ([Colophon CMS](@/colophon/_index.md), [MiniBTC](@/minibtc/_index.md), and [AI Operations Layer](@/ai-operations-layer/_index.md)).

## Bug #1: The STDIO `stdout` corruption trap

Over STDIO transport, the MCP host (Claude Code, Cursor, Claude Desktop) launches your server as a child process and speaks **strict newline-delimited JSON-RPC 2.0 over `stdin` and `stdout`**.

The moment *anything* writes non-JSON bytes to `stdout`—a `console.log("Ready!")`, Python `print()`, Rust `println!`, `dotenv` startup banner, `cargo run` build output, or an unconfigured `tracing_subscriber`—the host's JSON parser blows up and silently kills your server!

### Route 100% of diagnostic output to `stderr`

```rust
// Rust: tracing_subscriber defaults to stdout! Explicitly bind stderr.
tracing_subscriber::fmt()
    .with_writer(std::io::stderr)
    .with_ansi(false)
    .init();
```

```python
# Python: never call bare print(); force logging to sys.stderr
import sys, logging
logging.basicConfig(stream=sys.stderr, level=logging.INFO)
```

```javascript
// Node / TypeScript: console.log writes to stdout! Use console.error.
console.error('[mcp] server ready on stdio');
```

**Watch out for `cargo run` and `npm run` wrappers!** Never point `.mcp.json` at `"command": "cargo", "args": ["run"]` or `"npm run start"`—both print compiler/banner status lines to `stdout` or `stderr` and add startup latency. Always point your MCP config directly at the compiled binary (`./target/release/my-mcp-server`) or `node dist/server.js`.

### Test your STDIO server raw in 5 seconds (zero AI client needed)

Send `initialize` and `tools/list` directly on `stdin`, redirect `stderr` to a log file, and pipe `stdout` straight into `jq`—if `jq` fails on line 1, you just proved you have a `stdout` leak:

```bash
printf '%s\n%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"cli","version":"0.1"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | ./target/release/my-mcp-server 2>mcp-stderr.log | jq .
```

### Capture live client ↔ server JSON-RPC traffic with a 12-line wire tee

When your server works in `curl`/CLI tests yet fails inside Claude Code or Cursor, wrap your binary temporarily in a tiny transparent logger script so you see **every exact byte** flowing in both directions:

```bash
#!/usr/bin/env bash
# scripts/mcp-tap.sh — temporarily point .mcp.json here to trace exact JSON-RPC frames
LOG="/tmp/mcp-wire.log"
tee -a "${LOG}.in" | /path/to/my-mcp-server 2>>"${LOG}.err" | tee -a "${LOG}.out"
```

One look at `/tmp/mcp-wire.log.out` immediately exposes stray banners, missing `"jsonrpc":"2.0"` fields, or malformed tool results.

## Bug #2: MCP context bloat (and why 60 tools make agents pick worse actions)

Every tool returned by `tools/list` is serialized into the model's system prompt upfront on **every single turn**. Connect GitHub MCP + Postgres MCP + Browser MCP + Linear MCP globally, and 60–100 verbose tool schemas routinely eat **15,000–35,000 tokens** before the user asks one question!

Worse than the API bill is **tool selection degradation**: once a prompt lists 25 near-duplicate tools (`get_issue`, `fetch_issue`, `search_issues`, `list_issues`, `find_issue`), models confuse argument names, invent parameters, and loop more frequently. (We documented a concrete version of schema friction in our [local Qwen tool-calling traps](@/posts/qwen-code-and-local-coding-agents-guide.md), where an over-strict `enum` forced the model to make a confident, wrong call.)

### Measure your server's exact schema footprint in one command

Pipe `tools/list` into Python and budget your server under **~1,500–2,500 tokens total** (`~4 chars/token` rough estimate):

```bash
printf '%s\n%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"budget","version":"0.1"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | ./target/release/my-mcp-server 2>/dev/null \
  | tail -n 1 \
  | python3 -c 'import sys,json; tools=json.load(sys.stdin)["result"]["tools"]; chars=len(json.dumps(tools)); print(f"{len(tools)} tools | {chars:,} chars (~{chars//4:,} tokens)")'
```

### Five rules that cut MCP token bloat by 70–80%

| Rule | Bloated anti-pattern | Clean, compact fix |
|---|---|---|
| **1. Consolidate CRUD into 5–8 cohesive tools** | Exposing 30 thin REST endpoints (`get_user_email`, `get_user_role`, ...) | 5–8 task-oriented domain tools (`list_entries`, `get_entry`, `save_draft`) |
| **2. Keep tool descriptions to 1–2 crisp sentences** | 250-word marketing prose + redundant parameter lists in `description` | 1 sentence on **when to call it** + 1 sentence on **what it returns or refuses** |
| **3. Hard-cap tool response bytes & rows** | Dumping 200 KB HTML or 500 Postgres rows straight into chat history | Cap at `<= 16 KiB` / `20–50` rows and return `{"truncated": true, "next_cursor": "..."}` |
| **4. Scope MCP servers per repo (`.mcp.json`)** | Enabling 8 global MCP servers across every coding session | Keep global config empty; declare only the 1–2 needed servers in each repo's `.mcp.json` |
| **5. Keep `tools/list` byte-stable across turns** | Sorting tools non-deterministically or putting live timestamps in descriptions | Stable tool JSON preserves [KV / prompt cache prefixes](@/posts/kv-cache-explained-long-prompts-ram-and-prompt-caching.md) and slashes latency |

### Example: clean project-scoped `.mcp.json` (instead of global bloat)

```json
{
  "mcpServers": {
    "postgres-dev": {
      "command": "/usr/local/bin/postgres-mcp-readonly",
      "args": ["--max-rows", "50", "--max-bytes", "16384"],
      "env": {
        "DATABASE_URL": "${DEV_MCP_READONLY_URL}"
      }
    }
  }
}
```

## Using the official MCP Inspector for interactive schema checks

Before wiring a new server into Claude Code or Cursor, run Anthropic's MCP Inspector locally to inspect `tools/list`, fire test tool arguments interactively, and watch `stderr` logs side by side without burning LLM API tokens:

```bash
# Inspect your compiled STDIO server interactively in a local browser UI
npx @modelcontextprotocol/inspector ./target/release/my-mcp-server
```

Verify three things inside Inspector before closing your PR: every tool description fits cleanly in two lines, invalid arguments return structured `isError: true` hints without crashing the server, and oversized lookups truncate cleanly under your byte cap.

## Return actionable errors (`isError: true`) & track gaps honestly

When a tool fails validation or finds zero rows, **never crash the STDIO process or return a silent empty string**—return `isError: true` with the exact recovery hint (`"Unknown collection 'blog'; valid collections: posts, docs"`). And if you are moving from local STDIO tools to hosted multi-tenant SaaS MCP, switch to [stateless Streamable HTTP MCP in Rust](@/posts/building-stateless-streamable-http-mcp-server-in-rust.md) with [draft-only security scopes](@/posts/securing-mcp-servers-for-ai-agents.md) and honest tool-call telemetry ([AI observability](@/posts/ai-observability-honest-telemetry.md)).

## Frequently asked questions

**Why does my local STDIO MCP server disconnect or fail silently right on startup?**
The #1 cause is writing anything other than valid JSON-RPC frames to `stdout`—such as `console.log()`, Python `print()`, Rust `println!()`, or a library startup banner. In STDIO transport, `stdout` is the wire protocol itself; all logs must go strictly to `stderr`.

**Why do MCP servers make Claude Code or Cursor slow and expensive?**
Every connected MCP server injects all of its tool names, descriptions, and full JSON input schemas into the prompt upfront—before you even ask a question. Loading 60 verbose tools can burn 15,000–30,000 input tokens on every single turn and degrade tool selection accuracy.

**How do you reduce MCP context bloat without losing functionality?**
Keep each server focused on 5–10 high-leverage tools, write short unambiguous descriptions, avoid huge nested JSON schemas or long enum lists, truncate large tool responses to a strict byte cap, and enable only the MCP servers needed for the current project via project-local `.mcp.json`.

**How do you test a local STDIO MCP server from the command line without an AI client?**
Pipe a newline-delimited JSON-RPC `initialize` and `tools/list` payload directly into the server binary on `stdin` and verify that `stdout` emits strictly valid JSON lines while logs appear only on `stderr`.
