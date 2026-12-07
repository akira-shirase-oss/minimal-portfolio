+++
title = "Codex vs Claude Code vs Cursor for real repos"
description = "How Codex, Claude Code, and Cursor compare on real codebases: terminal vs IDE loops, why one agent shouldn't review itself, and how to choose."
date = 2026-11-30T09:45:00-05:00

[taxonomies]
tags = ["ai", "architecture", "reliability"]

[extra]
noindex = true
kind = "guide"

[[extra.faqs]]
q = "Is Claude Code better than Cursor for large codebases?"
a = "For cross-cutting backend changes that depend heavily on running CLI compilers, migrations, and multi-service test suites, terminal agents like Claude Code usually have less friction than clicking through inline editor diffs. For visual frontend iteration and fast manual coding with autocomplete, Cursor is often faster."

[[extra.faqs]]
q = "Can I use both `CLAUDE.md` and `AGENTS.md` in the same repo?"
a = "Yes\u2014many teams keep the canonical engineering rules in AGENTS.md and point CLAUDE.md to it (or keep them small and synced) so both Claude Code and Codex follow the exact same build, test, and safety gates."

[[extra.faqs]]
q = "Why do coding agents pass unit tests and still ship broken fixes?"
a = "Because the same context that wrote a fix tends to write a test proving the happy path it just imagined, rather than attacking edge cases, concurrency, or rollback paths. Separating implementation from an adversarial second-reader pass catches far more real bugs than switching models alone."
+++

Most comparisons of **Codex vs Claude Code vs Cursor** turn into a popularity contest over one-shot toy prompts ("build a snake game in 30 seconds"). That tells you almost nothing about how these tools behave on day 40 of a real repository with migrations, CI checks, security boundaries, and subtle regressions.

Across the twelve public repositories in this workspace—mostly Rust, PostgreSQL, SvelteKit, and Astro—we use **Claude Code** and **Codex** daily in terminal workflows, and compare that model directly against **IDE-first editors like Cursor**. To be upfront about scope: our hands-on multi-repo review logs come from running Claude Code and Codex in the terminal, while the Cursor contrast below focuses on the architectural difference between an inline IDE loop and a CLI/background-agent loop rather than synthetic speed benchmarks.

The biggest lesson from shipping real code with these tools is counterintuitive: **picking one "best" coding agent matters less than separating the agent that writes a fix from the agent that tries to break it.**

## Quick decision table

| Dimension | Claude Code (CLI) | Codex (CLI / Cloud agent) | Cursor (AI-native IDE) |
|---|---|---|---|
| **Primary surface** | Terminal inside your repo | Terminal CLI + sandboxed cloud/worktree tasks | Full VS Code-fork editor with inline diffs |
| **Best workflow** | Deep multi-file refactors, interactive debugging, long context repo work | Scoped implementation tickets, parallel worktrees, strict adversarial code reviews | Fast visual editing, UI/CSS iteration, tab-autocomplete while *you* steer file by file |
| **Instruction file** | `CLAUDE.md` | `AGENTS.md` | `.cursor/rules/` (plus `AGENTS.md`) |
| **Verification loop** | Runs build, tests, and shell commands directly in your shell | Runs commands in sandboxed execution; strong at diff/contract audits | Inline accept/reject hunks + integrated terminal |
| **Main failure mode** | Confident over-editing if scope isn't pinned; context bloat on huge sessions | Can stay overly narrow or hit sandbox walls on network/local-service drills | Easy to accept plausible-looking inline diffs without running a full adversarial test suite |

## The real split: terminal agent vs. inline IDE

People compare **Cursor vs Claude Code** and **Codex vs Claude Code** as if all three solve the exact same interaction loop. They don't. *(For a dedicated late-2026 head-to-head on Cursor's new Plus/Premium/Super/Ultra pricing vs Claude Max/Ultra, `.cursor/rules/*.mdc` vs `CLAUDE.md`, and Hooks vs Cloud Agents/Bugbot, see [Claude Code vs Cursor in 2026: real pricing, rules & workflows](@/posts/claude-code-vs-cursor-pricing-rules-workflows-2026.md).)*

### 1. Inline IDE editing (Cursor)
In an AI-native editor like Cursor, **you stay in the driver's seat at the file and line level**:
- Tab completion accelerates boilerplate, types, and repetitive JSX/CSS edits while you think.
- Visual inline diffs make UI work, CSS layout tweaks, and exploratory refactors easy to inspect immediately.
- Where it gets dangerous: when you let an IDE composer touch 15 backend files at once, clicking "Accept All" feels fast—and silently skips proving whether an edge case or security invariant broke.

### 2. Interactive terminal agent (Claude Code)
Claude Code lives where compilers, test runners, `git`, `sqlx`, and `curl` already live:
- It reads across crates, edits multiple files, runs `cargo test` or Playwright, reads the actual compiler/runtime error, and iterates until the command exits zero.
- In our workspace, Claude Code is strongest when a task crosses boundaries—for example, changing a Rust handler, updating the SvelteKit client, adjusting the migration, and verifying the end-to-end build in one session.
- Its failure mode is **scope creep and self-confirmation**: after writing a complex fix, the same session is biased toward believing its own fix works.

### 3. Sandboxed task & audit agent (Codex)
Codex fits cleanly into two jobs: **scoped implementation in isolated branches/worktrees** and **adversarial second-reader code reviews**:
- Because it starts clean against the repository contract (`AGENTS.md`, `ROADMAP.md`, test suite) without the writer's conversational bias, it excels at reading a diff the way an attacker or unlucky operator would.
- Its failure mode is the flip side of isolation: when a test requires live external services, real hardware (like a Mac microphone), or local environment quirks outside a sandbox, you have to run those drills deliberately and feed the real output back.

## Why one coding agent should never review its own fixes

Proofreading your own writing rarely works because you read what you *meant* to write, not what is on the page. Coding agents suffer from the exact same blind spot—whether you use Claude Code, Codex, or Cursor.

When we ran an independent outside gap review across our first five built Rust systems ([Colophon CMS](@/colophon/_index.md), [Service Monitor](@/service-monitor/_index.md), [Durable Runner](@/durable-runner/_index.md), [jsrt](@/js-runtime/_index.md), and [MiniBTC](@/minibtc/_index.md)), that review found **151 gaps (50 High severity)** even though the test suites were green ([fixes need a second reader](@/posts/fixes-need-a-second-reader.md)).

Even more telling: after we wrote the fixes, **a second independent review found serious bugs inside the fixes themselves** ([the fixes landed, and the reviews found bugs in the fixes](@/posts/the-fixes-had-bugs-too.md)):

- **Colophon CMS:** A new GraphQL limit introduced a parser crash reachable by any signed-in user, and a sign-in link ceiling allowed one client to lock out an entire project.
- **Payment Sandbox:** A conflict-handling fix interacted with the retry rule so a restore path could double-charge.
- **Service Monitor:** A global login throttle refused 19 of 20 valid logins under noise.
- **MiniBTC:** A new peer stall-scoring rule banned an honest peer in about three minutes.
- **Durable Runner:** A framing fix caused a torn batch to poison the next restart.

None of those were caught by the session that wrote the patch. Every one of them was caught by handing the merged diff to a fresh reviewer session instructed to attack the real binary.

## The workflow that actually scales across all three

You don't have to pick a single tool religiously. A clean division of labor beats loyalty to one CLI or IDE:

1. **Pin repo truth in `AGENTS.md` / `CLAUDE.md` (and keep it short):** Put build commands, invariants (e.g., *"every fix needs a test that fails without it"*), and forbidden patterns in version control—never rely on remembering to paste them into chat. Keep untrusted third-party instructions out of those files (see [five lessons from the AGENTS.md hijack](@/posts/php2shell-pingcap-railway-agents-md-lessons.md)).
2. **Isolate the database for agents:** Never point a coding agent at staging or a shared local database. Give tests ephemeral databases and checksummed migrations ([how to isolate PostgreSQL for AI coding agents](@/posts/isolating-postgresql-for-ai-coding-agents.md)).
3. **Require mutation-proof tests on security and durability fixes:** A passing test means nothing if it still passes when the protection is deleted ([proving security attack tests fail](@/posts/mutation-testing-explained-with-security-harness.md)).
4. **Use a fresh second reader before calling anything done:** Write with Claude Code or Cursor; review the diff and run attack tests with Codex (or vice versa). Fresh context eliminates sunk-cost bias.

## Honest verdict: which one should you pick?

- **Choose Cursor** if you spend most of your day actively typing code, iterating on frontend/UI layouts visually, and want fast inline tab-completion and hunk-by-hunk editing inside an IDE.
- **Choose Claude Code** if you live in the terminal, work across backend/infra/tests in multi-file loops, and want an interactive partner that runs your real compiler, migrations, and test harness directly.
- **Choose Codex** if you want clean, scoped branch/worktree execution and disciplined, low-bias reviews against explicit repo contracts.
- **Best setup for serious production code:** Pair **one builder + one independent reviewer** (for example, Claude Code or Cursor to build, Codex in a clean context to audit and attack the diff).

## Frequently asked questions

**Is Claude Code better than Cursor for large codebases?**
For cross-cutting backend changes that depend heavily on running CLI compilers, migrations, and multi-service test suites, terminal agents like Claude Code usually have less friction than clicking through inline editor diffs. For visual frontend iteration and fast manual coding with autocomplete, Cursor is often faster.

**Can I use both `CLAUDE.md` and `AGENTS.md` in the same repo?**
Yes—many teams keep the canonical engineering rules in `AGENTS.md` and point `CLAUDE.md` to it (or keep them small and synced) so both Claude Code and Codex follow the exact same build, test, and safety gates.

**Why do coding agents pass unit tests and still ship broken fixes?**
Because the same context that wrote a fix tends to write a test proving the happy path it just imagined, rather than attacking edge cases, concurrency, or rollback paths. Separating implementation from an adversarial second-reader pass catches far more real bugs than switching models alone.
