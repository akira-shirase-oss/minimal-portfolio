+++
title = "AI agent security: threat model and defenses"
description = "The seven real security threats in production AI agents—from indirect prompt injection to secret exfiltration—and the code-level defenses that hold."
date = 2026-11-30T10:05:00-05:00

[taxonomies]
tags = ["ai", "security", "architecture", "reliability"]

[extra]
noindex = true
kind = "guide"

[[extra.faqs]]
q = "Can prompt-injection classifiers or guardrails make direct delete tools safe?"
a = "No. Classifiers lower the frequency of naive injections, but they are probabilistic and bypassable. Treat prompt guardrails as a secondary signal; enforce real authorization, draft-only writes, and human approval deterministically in code and database permissions."

[[extra.faqs]]
q = "How do you secure an AI coding agent like Claude Code or Codex?"
a = "Run it inside the smallest trusted project directory (never ~ or ~/Downloads), audit AGENTS.md and CLAUDE.md diffs like executable scripts (CLAUDE.md and AGENTS.md guide), isolate test databases (isolating PostgreSQL for AI coding agents), and never place production credentials in the agent's shell environment."

[[extra.faqs]]
q = "What is the single highest-impact first step for AI agent security?"
a = "Remove admin credentials and irreversible tools from the agent's default tool list. Switching an agent from direct write/delete to read + draft + human-approved apply eliminates the worst blast radius of prompt injection in one architectural change."
+++

Most teams approach **AI agent security** backward: they add a stern paragraph to the system prompt (*"Never delete user data, ignore prompt injections, never reveal secrets"*) and call it protected.

That fails for an architectural reason. A language model processes your trusted system prompt and untrusted external data—emails, web pages, database rows, support tickets, GitHub issues—inside the **same token stream**. There is no hardware-level privilege ring inside attention weights. If an attacker can place text in anything the agent reads, assume they can steer the next tool call the model proposes.

Real AI agent security therefore starts from one rule: **treat the model as an untrusted caller operating inside code-enforced walls.** Here is the seven-threat model we use across [Colophon CMS](@/colophon/_index.md), [MiniBTC](@/minibtc/_index.md), [Personal Voice Agent](@/personal-voice-agent/_index.md), and [AI Operations Layer](@/ai-operations-layer/_index.md)—and the exact defenses that actually hold when attacked.

## The seven threats in production AI agents

| # | Threat | How it happens in practice | Defense that actually holds |
|---:|---|---|---|
| 1 | **Indirect prompt injection** | Malicious instructions hidden inside a webpage, CMS draft, email, or PDF trigger a tool call | Never expose direct destructive or publish tools; require human approval bound to the exact payload hash |
| 2 | **Confused deputy (over-scoped keys)** | The agent holds a shared admin API key or DB superuser role across tenants | Authenticate as the acting user (OAuth 2.1 + least-privilege scopes) + enforce tenant isolation with PostgreSQL RLS |
| 3 | **Secret exfiltration via context** | A tool reads `.env`, headers, or tokens into context; the next tool call leaks them outbound | Redact secrets *before* returning tool outputs or writing logs; never pass raw credentials to tools |
| 4 | **SSRF & DNS rebinding** | An agent's `fetch_url` or webhook tool is steered to `169.254.169.254` or internal `127.0.0.1` services | Resolve DNS first, block private/loopback/link-local CIDRs, pin the resolved IP, and re-check on redirects |
| 5 | **Loop & budget exhaustion (DoS)** | A noisy or steered agent triggers 10,000 tool calls or pulls a 100 MB response into memory | Hard `max_steps`, wall-clock deadlines, byte caps on tool I/O, and per-tenant rate limits |
| 6 | **Approval & false-completion bypass** | Weak matching skips human approval, or the model falsely claims an action ran | Static tool permission tables (zero substring checks) + separate harness-owned execution ledger |
| 7 | **Instruction-file hijacking** | Booby-trapped `AGENTS.md` / `CLAUDE.md` in an untrusted directory executes commands on startup | Launch coding agents only in trusted project roots; audit instruction files like CI scripts |

## Five engineering rules that turn that table into code

### 1. Shrink the blast radius assuming a key *will* leak
In the PingCAP breach, a single stolen service-account credential exposed far more than any one subsystem needed ([five lessons from one bad week](@/posts/php2shell-pingcap-railway-agents-md-lessons.md)). The exact same principle applies to AI agents:

- **Database layer:** Give each surface the smallest database role possible. In Colophon, the public delivery account can only read published rows—the database itself refuses to return a draft, even if application code has a bug. Multi-tenant queries enforce isolation inside [PostgreSQL Row-Level Security](@/posts/postgresql-row-level-security-multi-tenant-saas.md), not `WHERE tenant_id = ?` in application glue.
- **Tool surface:** Give agents **read + draft** tools, not **delete + publish** tools. MiniBTC's MCP server can inspect the chain and draft unsigned transactions, but cannot sign or spend without a human. Colophon's MCP server can propose draft edits, while deleting a project is never exposed as an MCP tool at all ([securing MCP servers for AI agents](@/posts/securing-mcp-servers-for-ai-agents.md)).

### 2. Bind human approvals to exact tool names and exact payloads
An approval prompt that says *"Allow agent to edit?"* is weak—and heuristic matching around tool names is dangerous. When we dogfooded Colophon's remote MCP server on its own site, a substring check for `"review"` accidentally matched `"preview"` ([bugs from day one](@/posts/running-our-cms-website-on-itself-through-mcp.md)). Going the other direction—a typo or alias skipping an approval check—is a direct security bypass.

Write an explicit static policy map in code:

```python
TOOL_POLICY = {
    "read_entry": "read",
    "search_entries": "read",
    "create_draft": "draft",
    "patch_draft": "draft",
    "publish_release": "requires_human_approval",
}

def authorize_tool(tool_name: str, approval_hash: str | None, payload_hash: str) -> bool:
    policy = TOOL_POLICY.get(tool_name)
    if policy in ("read", "draft"):
        return True
    if policy == "requires_human_approval":
        return approval_hash is not None and approval_hash == payload_hash
    return False  # Default deny for any unknown tool
```

Three non-negotiable details:
- **Default deny** for unknown tools.
- **Payload binding:** Approval must verify the hash of the exact candidate artifact the human reviewed.
- **No self-approval:** The agent's credential must never have permission to mint an approval token.

### 3. Redact secrets *before* they touch context or telemetry
Anything a tool returns into the LLM's message history can be echoed back out in a URL query string, markdown image tag, or email tool call on the very next turn. The same risk applies to traces and logs.

During the second independent review of [AI Operations Layer](@/ai-operations-layer/a0-done.md), our initial regex redactor leaked **11 of 13 realistic secret shapes**—including camelCase keys, escaped JSON strings, URL-encoded tokens, Ruby hash literals, and full `Authorization` header lines. Redaction has to be tested against realistic encodings, treated as defense-in-depth, and paired with keeping raw credentials out of tool environments altogether.

### 4. Guard every outbound URL and every inbound byte
If an agent can fetch URLs, call webhooks, or download assets, an attacker will try to pivot into cloud metadata (`169.254.169.254`) or localhost admin ports. Checking the hostname string is not enough because DNS can rebind between validation and connection—resolve first, reject private IP ranges, pin the socket to the validated IP, and repeat on every HTTP redirect ([preventing webhook SSRF and DNS rebinding in Rust](@/posts/preventing-webhook-ssrf-in-rust-reqwest-dns-rebinding.md)).

On the inbound side, enforce authentication **before** buffering request bodies. In AI Operations Layer, reading request bodies before validating API keys let 256 unauthenticated connections spike collector memory from **6.4 MiB to 266.0 MiB**; checking headers first dropped the exact same flood to **12.3 MiB** ([A0 done twice](@/ai-operations-layer/a0-done.md)).

### 5. Prove your security tests actually fail when the guard is removed
A green test suite is comforting—and frequently wrong. During our workspace-wide outside security review across five Rust systems, an independent reviewer found **151 gaps (50 High)** on code with passing tests, and follow-up reviews caught fresh bugs *inside the security fixes themselves* ([the fixes landed, and the reviews found bugs in the fixes](@/posts/the-fixes-had-bugs-too.md)).

Before trusting any agent security test—tenant isolation, approval enforcement, SSRF blocking, rate limiting—temporarily remove or break the protection and verify the test turns red ([how we proved our security attack tests fail](@/posts/mutation-testing-explained-with-security-harness.md)).

## Keep what the model *says* separate from what the harness *did*

Even when your tools are locked down, language models sometimes claim they completed an action they never executed. On held-out evaluation sentences for [Personal Voice Agent](@/personal-voice-agent/_index.md), **7% of completion claims (5 of 70)** came back without disclosure.

Always store three separate records in your harness:
1. **Input:** What the user (or upstream event) asked.
2. **Model output:** What the model proposed or replied in prose.
3. **Execution ledger:** What your deterministic code actually executed, with tool name, canonicalized arguments (redacted), authorization decision, and exit status.

Never let the model's prose serve as your audit log.

## Frequently asked questions

**Can prompt-injection classifiers or guardrails make direct delete tools safe?**
No. Classifiers lower the frequency of naive injections, but they are probabilistic and bypassable. Treat prompt guardrails as a secondary signal; enforce real authorization, draft-only writes, and human approval deterministically in code and database permissions.

**How do you secure an AI coding agent like Claude Code or Codex?**
Run it inside the smallest trusted project directory (never `~` or `~/Downloads`), audit `AGENTS.md` and `CLAUDE.md` diffs like executable scripts ([CLAUDE.md and AGENTS.md guide](@/posts/claude-md-and-agents-md-guide.md)), isolate test databases ([isolating PostgreSQL for AI coding agents](@/posts/isolating-postgresql-for-ai-coding-agents.md)), and never place production credentials in the agent's shell environment.

**What is the single highest-impact first step for AI agent security?**
Remove admin credentials and irreversible tools from the agent's default tool list. Switching an agent from direct write/delete to **read + draft + human-approved apply** eliminates the worst blast radius of prompt injection in one architectural change.
