+++
title = "Claude Code agents, hooks & GitHub workflows: practical engineering guardrails"
description = "How to run Claude Code subagents, PreToolUse/PostToolUse hooks, and GitHub PR workflows safely on real repos without letting agents ship silent bugs."
date = 2026-12-05T11:20:00-05:00

[taxonomies]
tags = ["ai", "architecture", "security", "reliability"]

[extra]
kind = "guide"
seo_title = "Claude Code Agents, Hooks & GitHub Workflows (Real Guide)"
related = ["claude-code-complete-engineering-guide", "claude-md-and-agents-md-guide", "codex-vs-claude-code-vs-cursor"]

[[extra.faqs]]
q = "What are Claude Code subagents and when should you use them?"
a = "Subagents are separate agent sessions launched with a clean, isolated context window for a focused job—such as codebase research, running an independent security review, or testing a single module. They prevent context window bloat in your main session and remove the author's confirmation bias during code review."

[[extra.faqs]]
q = "How do Claude Code hooks work?"
a = "Hooks are deterministic shell commands configured in .claude/settings.json that fire automatically at lifecycle events like PreToolUse or PostToolUse. Unlike prompt instructions in CLAUDE.md, hooks cannot be forgotten or talked around—they deterministically block dangerous commands, run formatters, or enforce secret/lint checks."

[[extra.faqs]]
q = "How do you use Claude Code with GitHub pull requests safely?"
a = "Keep agents working on feature branches (never pushing directly to main), run full CI checks (tests, lint, migration checksums, attack suites) on every PR, and use a separate reviewer session with fresh context to audit the diff before human merge."

[[extra.faqs]]
q = "Why shouldn't the same Claude Code session review its own pull request?"
a = "A session that just wrote a patch carries all its own assumptions in context and tends to validate the happy path it imagined. In our 12-repo workspace, handing merged fixes to a fresh adversarial reviewer caught serious bugs inside our own security fixes that the writing session missed completely."
+++

Running one interactive Claude Code session on a single feature is easy (see our [Claude Code install, pricing, and usage guide](@/posts/claude-code-complete-engineering-guide.md)). Scaling agentic workflows across real repositories—with **subagents**, **deterministic hooks**, and **GitHub PR loops**—is where teams either multiply their engineering speed or drown in plausible-looking regressions.

Across the twelve public repositories in this workspace (including [Colophon CMS](@/colophon/_index.md), [Service Monitor](@/service-monitor/_index.md), [Durable Runner](@/durable-runner/_index.md), and [Payment Sandbox](@/payment-sandbox/_index.md)), we learned one rule the hard way: **prompt instructions are suggestions; hooks, isolated subagents, and CI gates are guarantees.**

Here is how to wire Claude Code agents, hooks, and GitHub workflows so they catch real bugs instead of shipping them faster.

## 1. Subagents: when to split context instead of stuffing one chat

Once a single Claude Code thread crosses 40+ tool calls across ten files, context degrades: the model forgets earlier constraints, repeats failed edits, and misses subtle side effects.

Use **subagents** for three specific jobs:

| Subagent role | Context mode | Why it works better than one big thread |
|---|---|---|
| **Codebase researcher** | Read-only | Explores 30 files and returns a crisp 20-line map without polluting your main thread with raw file dumps |
| **Parallel test / module worker** | Isolated worktree / branch | Implements or verifies independent slices simultaneously without stepping on each other's uncommitted files |
| **Adversarial security / diff reviewer** | Fresh context (never the author!) | Attacks the diff cold—checking tenant isolation, authz, error paths, and crash safety without the writer's confirmation bias |

Why the third role matters most: during our security remediation sprint across five Rust services, **three of four security fixes introduced brand-new S1/S2 bugs**—a parser crash, a double-charge restore path, and a global login lockout—and every single one was caught only by a fresh independent reviewer ([the fixes had bugs too](@/posts/the-fixes-had-bugs-too.md)).

## 2. Claude Code hooks: deterministic guardrails that never forget

Your `CLAUDE.md` and `AGENTS.md` files teach the model how your repo works ([CLAUDE.md and AGENTS.md guide](@/posts/claude-md-and-agents-md-guide.md)). **Hooks** enforce the rules that must *never* be violated even when context is full.

Configure hooks in `.claude/settings.json` (project-shared) or `~/.claude/settings.json` (personal):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "python3 scripts/claude-guard-bash.py"
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "Edit|Write",
        "hooks": [
          {
            "type": "command",
            "command": "bash scripts/check-no-secrets-or-mutants.sh"
          }
        ]
      }
    ]
  }
}
```

### Three hooks that actually pay off on day one

1. **`PreToolUse` on `Bash` — block destructive commands before they run:**
   Exit with code `2` (blocking error) if a shell command attempts `git push --force`, `git reset --hard`, `rm -rf /`, editing an already-applied SQL migration file, or touching `.env` / credential paths.
2. **`PostToolUse` on `Edit|Write` — instant hygiene check:**
   Check touched files immediately for leaked API keys, debug markers (we block any `// MUTANT` harness marker from ever reaching a commit), or broken formatting (`rustfmt --check`, `prettier`).
3. **Never let a hook silently pass on broken pipes:**
   Remember the classic shell bug—under `set -o pipefail`, piping output into `grep -q` triggers `SIGPIPE 141` and can invert your check! Always run `grep -q pattern file` directly on the file and test every hook against a known-bad input ([why `pipefail` + `grep -q` breaks CI](@/posts/pipefail-grep-q-sigpipe-141.md)).

## 3. Practical Claude Code + GitHub workflow

Whether you run Claude Code locally with the `gh` CLI or trigger automated reviews in GitHub Actions, keep the merge boundary strict:

```text
1. Branch from main       → feat/<scoped-change> (never commit straight to main)
2. Red-first test         → Write failing test for the bug + failure path
3. Implement + verify     → Run full fmt, lint, unit, and integration suite locally
4. Fresh reviewer pass    → Separate subagent / Codex / Claude session audits `git diff main...HEAD`
5. Open PR via `gh pr`    → CI runs tests with `--no-fail-fast`, attack suite, and mutation proof
6. Human approves & merges
```

### Two GitHub CI rules for agent-authored PRs

- **Run every test suite in separate jobs (or `--no-fail-fast`).** An early lint failure must never hide a failing security attack suite or crash drill—otherwise broken security tests sit unrun for days.
- **Pin migration checksums in CI.** Coding agents love "cleaning up" an existing SQL migration file instead of creating a new one—which breaks every staging and production database that already applied the earlier migration. Commit a migration checksum manifest and fail CI if any historical migration changes.

## 4. Keep agent workflows observable (don't trust summaries alone)

An agent saying *"All tests passed and the fix is verified"* is a claim, not evidence. Require the actual command output, failing-before / passing-after test names, and explicit notes on anything skipped or unverified (for deeper telemetry architecture on agent runs, see [AI observability: why telemetry must show gaps](@/posts/ai-observability-honest-telemetry.md) and our [AI Operations Layer](@/ai-operations-layer/_index.md) build log).

## Frequently asked questions

**What are Claude Code subagents and when should you use them?**
Subagents are separate agent sessions launched with a clean, isolated context window for a focused job—such as codebase research, running an independent security review, or testing a single module. They prevent context window bloat in your main session and remove the author's confirmation bias during code review.

**How do Claude Code hooks work?**
Hooks are deterministic shell commands configured in `.claude/settings.json` that fire automatically at lifecycle events like `PreToolUse` or `PostToolUse`. Unlike prompt instructions in `CLAUDE.md`, hooks cannot be forgotten or talked around—they deterministically block dangerous commands, run formatters, or enforce secret/lint checks.

**How do you use Claude Code with GitHub pull requests safely?**
Keep agents working on feature branches (never pushing directly to `main`), run full CI checks (tests, lint, migration checksums, attack suites) on every PR, and use a separate reviewer session with fresh context to audit the diff before human merge.

**Why shouldn't the same Claude Code session review its own pull request?**
A session that just wrote a patch carries all its own assumptions in context and tends to validate the happy path it imagined. In our 12-repo workspace, handing merged fixes to a fresh adversarial reviewer caught serious bugs inside our own security fixes that the writing session missed completely.
