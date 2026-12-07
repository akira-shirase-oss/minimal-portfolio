+++
title = "RAG vs fine-tuning: deciding by failure modes, freshness, and cost"
description = "RAG vs fine-tuning explained for engineers: when retrieval beats fine-tuning, when LoRA adapters help, exact failure modes, and how to evaluate both."
date = 2026-12-05T11:30:00-05:00

[taxonomies]
tags = ["ai", "architecture", "reliability"]

[extra]
noindex = true
kind = "guide"
seo_title = "RAG vs Fine-Tuning: When to Use Each (Real Trade-Offs)"
related = ["mcp-vs-api-vs-rag", "llm-evaluation-metrics-and-harness", "why-ai-hallucinates-and-how-to-catch-it"]

[[extra.faqs]]
q = "When should I use RAG instead of fine-tuning an LLM?"
a = "Use RAG (Retrieval-Augmented Generation) whenever your model needs up-to-date facts, private documents, per-user permissions, or verifiable source citations. Fine-tuning bakes static patterns into weights and cannot keep up with changing databases, docs, or tenant access controls."

[[extra.faqs]]
q = "When is fine-tuning better than RAG?"
a = "Fine-tuning (or LoRA adapters) shines when you need consistent output formatting, domain-specific tone/style, strict tool-calling schemas, or smaller/cheaper local models to match a frontier model on a narrow, repeatable task—not for memorizing changing facts."

[[extra.faqs]]
q = "Does fine-tuning stop an LLM from hallucinating?"
a = "No. Fine-tuning can actually make a model sound more confidently wrong when asked about facts outside its training distribution. Grounding answers in retrieved evidence (RAG or scoped MCP tools) and enforcing an evaluation harness catches far more hallucinations."

[[extra.faqs]]
q = "Can you combine RAG and fine-tuning together?"
a = "Yes—this is a common production pattern at scale. Start with prompt engineering plus RAG first. Only add fine-tuning later if your eval suite shows the model consistently misformats citations, ignores retrieved context, or needs lower latency on a smaller model."
+++

**Start with RAG (or scoped tools) for knowledge, and only reach for fine-tuning when you need to change a model's *behavior*, format, or cost on a narrow task.**

Most teams reach for fine-tuning six months too early because "training a custom model" sounds more permanent than wiring up retrieval. Then a pricing table changes on Tuesday, a customer revokes document permissions on Wednesday, and the fine-tuned model happily recites Monday's deleted secrets with zero citations.

Across our [model-engineering learning track](@/learn/model-engineering/adapting-an-existing-model.md) (where we contrasted a frozen baseline, a full fine-tune, and a reversible adapter directly) and our real agent builds ([Colophon CMS](@/colophon/_index.md) and [AI Operations Layer](@/ai-operations-layer/_index.md)), the split between **RAG vs. fine-tuning** comes down to one clean rule: **weights store skills; databases store facts.**

## RAG vs. fine-tuning at a glance

| Dimension | RAG (Retrieval-Augmented Generation) | Fine-Tuning (Full or LoRA / Adapter) |
|---|---|---|
| **Primary superpower** | Injects fresh, verifiable, tenant-scoped facts at query time | Teaches repeatable style, compact schema adherence, or task-specific reasoning |
| **Knowledge freshness** | Instant (update the index or DB row → next query sees it) | Stale the day training finishes (requires retraining & redeploying weights) |
| **Per-user / multi-tenant permissions** | Clean — filter retrieval by `tenant_id` / RLS before the LLM ever sees text | **Very hard** — once a fact is inside weights, every caller can elicit it |
| **Citations & auditability** | High — cite exact document IDs, chunks, and timestamps | Low — weights cannot reliably prove *which* training row produced a claim |
| **Upfront engineering cost** | Low–Medium (chunking, hybrid search, evals) | Medium–High (curating clean datasets, training runs, regression suites, model hosting) |
| **Per-request token cost** | Higher (retrieved chunks consume input tokens; mitigate with [prompt caching](@/posts/kv-cache-explained-long-prompts-ram-and-prompt-caching.md)) | Lower (fewer system-prompt examples needed; lets you run a smaller model) |

## Why fine-tuning fails as a database (three real traps)

1. **Tenant leakage:** If you fine-tune one shared model on Customer A's and Customer B's support tickets, Customer B can often prompt the model into leaking Customer A's phrasing or identifiers. With RAG over PostgreSQL + [Row-Level Security](@/posts/postgresql-row-level-security-multi-tenant-saas.md), Customer A's rows never even enter the prompt.
2. **Stale facts & right-to-be-forgotten:** Deleting a user's records from Postgres or a search index takes milliseconds. Unlearning a record baked into model weights requires filtering the dataset and retraining from the base checkpoint.
3. **Silent regressions on general tasks:** Fine-tuning on 2,000 narrow JSON examples can quietly degrade instruction-following or refusal safety elsewhere unless you run an independent evaluation harness (see [LLM evaluation metrics and harness](@/posts/llm-evaluation-metrics-and-harness.md)).

## Where RAG fails (and how to fix it before fine-tuning)

RAG is not magic either—most "RAG doesn't work" complaints are actually **retrieval bugs**, not LLM bugs:

- **Pure vector search misses exact IDs, error codes, and function names.** Combine full-text search (PostgreSQL `tsvector` / BM25) with embeddings (**hybrid search**) so searching `ERR_42501` or `pg_advisory_xact_lock` finds exact matches.
- **Bad chunking cuts answers in half.** Preserve Markdown headings and code blocks as coherent chunks instead of slicing blindly every 500 characters.
- **No "I don't know" gate.** Instruct and test the harness to refuse when retrieved chunks do not contain the answer (see [why AI hallucinates and how to catch it](@/posts/why-ai-hallucinates-and-how-to-catch-it.md)).

And remember: if the model needs **live structured state** (an account balance, an open incident, a CMS draft) rather than prose snippets, skip document chunking and expose a typed tool or [MCP server](@/posts/mcp-vs-api-vs-rag.md) instead.

## When fine-tuning (or LoRA) actually wins

Once your prompt + RAG baseline is measured by a real eval set, fine-tuning earns its keep in four concrete cases:

1. **Distilling a frontier workflow into a tiny local/cheap model:** You have 10,000 verified input → output pairs from a large model, and fine-tuning a 7B–8B model cuts latency by 5× and API spend by 10× while matching your eval bar.
2. **Strict structured output / tool-calling reliability:** Teaching a smaller model your exact JSON schemas and refusal triggers (as we saw in our [local Qwen tool-calling tests](@/posts/running-local-llms-ollama-qwen-guide.md), base small models easily trip on subtle schema constraints).
3. **Specialized language or domain vocabulary:** Medical coding, legal clause extraction, or internal DSLs where few-shot prompts burn thousands of tokens on every request.
4. **Reversible adapters (LoRA):** Keeping the base model frozen and training a tiny adapter delta lets you swap, roll back, or A/B-test behavior cleanly without maintaining forked full weights—the exact isolation principle we demonstrated in [Chapter 8 of model engineering](@/learn/model-engineering/adapting-an-existing-model.md).

## Practical decision order (the 3-step ladder)

1. **Week 1 — Prompt + Hybrid RAG / MCP tools + 30 real test cases.** Ship fast, log real failures, and measure retrieval precision separately from answer quality.
2. **Week 3 — Fix retrieval, schemas, and prompt caching.** Nine times out of ten, fixing chunk boundaries, adding BM25 + metadata filters, and tightening tool schemas solves 90% of failures.
3. **Month 2+ — Fine-tune *only* a measured gap.** If latency, token cost, or formatting errors still fail your eval suite after retrieval is solid, fine-tune a small model/LoRA against your logged production traces—and prove it beats the baseline on held-out examples before deploying.

## Frequently asked questions

**When should I use RAG instead of fine-tuning an LLM?**
Use RAG (Retrieval-Augmented Generation) whenever your model needs up-to-date facts, private documents, per-user permissions, or verifiable source citations. Fine-tuning bakes static patterns into weights and cannot keep up with changing databases, docs, or tenant access controls.

**When is fine-tuning better than RAG?**
Fine-tuning (or LoRA adapters) shines when you need consistent output formatting, domain-specific tone/style, strict tool-calling schemas, or smaller/cheaper local models to match a frontier model on a narrow, repeatable task—not for memorizing changing facts.

**Does fine-tuning stop an LLM from hallucinating?**
No. Fine-tuning can actually make a model sound more confidently wrong when asked about facts outside its training distribution. Grounding answers in retrieved evidence (RAG or scoped MCP tools) and enforcing an evaluation harness catches far more hallucinations.

**Can you combine RAG and fine-tuning together?**
Yes—this is a common production pattern at scale. Start with prompt engineering plus RAG first. Only add fine-tuning later if your eval suite shows the model consistently misformats citations, ignores retrieved context, or needs lower latency on a smaller model.
