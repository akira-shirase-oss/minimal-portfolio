+++
title = "Payload CMS vs Colophon vs Git-based CMS: architecture compared"
description = "Honest comparison of Payload CMS, Colophon CMS, and Git-based CMS workflows: hosting footprint, database ownership, AI/MCP editing, and verifiable publishing."
date = 2026-12-04T15:15:00-05:00

[taxonomies]
tags = ["architecture", "web", "postgres"]

[extra]
seo_title = "Payload CMS vs Colophon vs Git CMS: Architecture Compared"
kind = "guide"
related = ["headless-cms-architecture-diagram", "headless-cms-vs-static-site-generator", "running-our-cms-website-on-itself-through-mcp"]

[[extra.faqs]]
q = "What is Payload CMS best used for?"
a = "Payload CMS is an open-source TypeScript headless CMS built directly inside Next.js (v3). It is a strong fit for teams already committed to Next.js + TypeScript who want code-first collections, rich React admin customization, and full ownership of their PostgreSQL or MongoDB database."

[[extra.faqs]]
q = "When is a self-hosted headless CMS better than a Git-based CMS?"
a = "A database-backed self-hosted headless CMS beats a Git-based CMS as soon as non-technical editors need instant drafts, media libraries, role-based permissions, scheduled publishing, or structured relational content without opening GitHub pull requests."

[[extra.faqs]]
q = "How does Colophon CMS differ from Payload CMS?"
a = "Payload CMS lives inside your Next.js TypeScript runtime and focuses on code-first Next.js app integration. Colophon CMS is a standalone Rust + Svelte + PostgreSQL CMS focused on low-memory self-hosting, strict Postgres Row-Level Security tenant isolation, immutable numbered release receipts that prove what was published, and draft-first MCP integration for AI agents."
+++

When teams look for a **self-hosted headless CMS** in 2026—specifically one they can own on their own database without SaaS per-seat traps—the short list usually comes down to three distinct architectures:

1. **Code-first Next.js CMS:** **Payload CMS** (TypeScript, embeds directly inside a Next.js app).
2. **Standalone database-backed CMS:** e.g. **[Colophon CMS](@/colophon/_index.md)** (Rust + Svelte + PostgreSQL with immutable release receipts and MCP), Directus, or Strapi.
3. **Git-based CMS / Static Site Generator:** Markdown files in Git (Zola, Astro, Hugo, Decap/Tina) where every edit is a commit.

To be upfront about our bias: we build **Colophon CMS** in the open and run **this portfolio (`404human.dev`) on Zola** (Git-based), while **Colophon's own site (`colophon.404human.dev`) runs on Colophon CMS itself**. That gives us zero reason to pretend one architecture wins every job.

## Quick architecture comparison

| Dimension | Payload CMS (v3) | Colophon CMS | Git-based CMS (Zola / Astro + Git) |
|---|---|---|---|
| **Runtime & language** | TypeScript + Next.js (Node.js) | Single Rust binary + SvelteKit studio | Static build only (zero runtime server) |
| **Content storage** | PostgreSQL or MongoDB | PostgreSQL with Row-Level Security (RLS) | Markdown / JSON files in a Git repo |
| **Schema definition** | Code-first TypeScript configs in your repo | Structured collections + migrations | Frontmatter conventions + build schemas |
| **Non-technical editors** | Strong (customizable React admin UI) | Strong (browser studio, media library, drafts) | Weak unless wrapped in a Git UI |
| **Proof of what published** | Standard version history rows | Immutable numbered release receipts + content digests | Full Git commit SHA history |
| **AI agent editing (MCP)** | Plugin/custom API integration | Built-in OAuth PKCE `/mcp` with draft-only guardrails | Direct repo edits via coding agents |
| **Hosting footprint** | Node.js server + DB (higher RAM, Next.js build coupling) | Small Rust binary + Postgres + static CDN output | Static CDN only ($0/mo on Cloudflare Pages) |

## 1. Where Payload CMS shines (and its real trade-offs)

**Payload CMS** earned its popularity honestly. By embedding directly inside Next.js, you get end-to-end TypeScript types from database schema to React components, local API calls without HTTP round-trips, hooks, authentication, and full SQL/MongoDB ownership—no proprietary cloud lock-in.

Where Payload can hurt if it does not match your team:

- **Next.js coupling:** If your frontend is Astro, SvelteKit, a native mobile app, or a plain static site, adopting Next.js solely to host Payload adds real operational weight.
- **Node.js memory & upgrade churn:** Running Next.js + Payload in production demands noticeably more RAM and build time than a standalone static site or a small Rust API binary, and Next.js major upgrades ripple directly into your CMS layer.
- **Multi-tenant isolation is on you:** You design access control in TypeScript hooks rather than enforcing tenant walls inside PostgreSQL Row-Level Security by default.

**Choose Payload CMS if** your team is already all-in on Next.js + TypeScript and wants a deeply customizable, code-first CMS coupled right into the same codebase.

## 2. Where a Git-based CMS (Zola / Astro) wins hands down

For a solo developer blog, engineering documentation, or a site where every author already lives in a terminal and Git, **a database-backed CMS is often unnecessary machinery.**

This very site (`404human.dev`) is built with Zola from plain Markdown files in Git:
- Zero runtime database to patch or back up.
- Builds 220+ pages in ~300 ms and deploys to Cloudflare Pages for $0/month.
- Every edit is diffable, reviewable in Git, and impossible to lose to a bad admin click.

The moment you hand a Git-based workflow to a marketing team, client, or non-technical writer who wants scheduled drafts, image cropping, and one-click preview links—Git stops being a superpower and becomes friction (see [Headless CMS vs Static Site Generator](@/posts/headless-cms-vs-static-site-generator.md)).

## 3. Where Colophon CMS fits (standalone Rust + verifiable releases)

We built [Colophon CMS](@/colophon/_index.md) specifically for the gap between heavy Node.js monoliths and raw Git repos (see the full [headless CMS architecture diagram](@/posts/headless-cms-architecture-diagram.md)):

- **Decoupled from Next.js:** Works cleanly with Astro, SvelteKit, static sites, or any API consumer over REST/GraphQL and static edge delivery.
- **Immutable release receipts:** Every publish creates a numbered, content-hashed release snapshot so you can prove *exactly* what was live at release #42 and roll back atomically—even if the server gets `kill -9`'d mid-publish.
- **Database-enforced multi-tenancy:** PostgreSQL Row-Level Security (RLS) enforces project boundaries inside the database, backed by mutation-proof cross-tenant attack tests.
- **Safe AI / MCP authoring:** AI assistants connect via OAuth 2.1 PKCE over `/mcp` with **draft-only permissions** so an agent can write and patch drafts without ever self-publishing live changes ([lessons from dogfooding Colophon over MCP](@/posts/running-our-cms-website-on-itself-through-mcp.md)).

**Honest caveat:** Colophon CMS is currently in **live alpha** (`colophonapp.404human.dev`) with a smaller plugin ecosystem than Payload CMS. If you need dozens of off-the-shelf Next.js ecommerce/form plugins today, Payload is far more mature; if you want a lean Rust + Postgres core with verifiable releases and safe MCP authoring, Colophon is built for that exact shape.

## Honest verdict: how to choose

- **Pick Git + Zola / Astro** if developers are the only authors and you want zero runtime servers.
- **Pick Payload CMS** if your product is already built on **Next.js + TypeScript** and you want mature, code-first React admin customization inside one repo.
- **Pick a standalone Rust/Postgres CMS like Colophon** if you want a frontend-agnostic headless CMS with low VPS memory usage, strict Postgres RLS, verifiable static releases, and draft-first AI/MCP workflows.

## Frequently asked questions

**What is Payload CMS best used for?**
Payload CMS is an open-source TypeScript headless CMS built directly inside Next.js (v3). It is a strong fit for teams already committed to Next.js + TypeScript who want code-first collections, rich React admin customization, and full ownership of their PostgreSQL or MongoDB database.

**When is a self-hosted headless CMS better than a Git-based CMS?**
A database-backed self-hosted headless CMS beats a Git-based CMS as soon as non-technical editors need instant drafts, media libraries, role-based permissions, scheduled publishing, or structured relational content without opening GitHub pull requests.

**How does Colophon CMS differ from Payload CMS?**
Payload CMS lives inside your Next.js TypeScript runtime and focuses on code-first Next.js app integration. Colophon CMS is a standalone Rust + Svelte + PostgreSQL CMS focused on low-memory self-hosting, strict Postgres Row-Level Security tenant isolation, immutable numbered release receipts that prove what was published, and draft-first MCP integration for AI agents.
