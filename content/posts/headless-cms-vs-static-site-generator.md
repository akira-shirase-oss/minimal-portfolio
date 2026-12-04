+++
title = "Headless CMS vs Static Site Generator (Zola / Astro)"
description = "When a static site generator (Zola or Astro) beats a headless CMS—and when editorial workflows, roles, and scheduled publishing justify a CMS."
date = 2026-11-23T14:15:00-05:00
updated = 2026-12-04

[taxonomies]
tags = ["architecture", "reliability", "web"]

[extra]
kind = "guide"
related = ["headless-cms-architecture-diagram", "payload-cms-vs-colophon-vs-git-cms", "static-site-draft-previews-astro-cloudflare-headless-cms"]

[[extra.faqs]]
q = "Can you pair Astro with a headless CMS?"
a = "Yes\u2014pairing an Astro static site generator with a headless CMS is one of the strongest modern architectures. Editors write and preview drafts in the CMS Studio, publishing triggers a webhook rebuild or edge cache purge, and public visitors get instant static HTML from a CDN with zero database queries on page load."

[[extra.faqs]]
q = "What is the main difference between a headless CMS and a static site generator?"
a = "A static site generator (like Zola, Astro, or Hugo) compiles Markdown/data files into plain HTML at build time with no runtime backend. A headless CMS stores structured content in a database behind a browser editor and exposes it over REST/GraphQL APIs to one or more frontends."

[[extra.faqs]]
q = "Is a static site generator better for SEO than a headless CMS?"
a = "Both can achieve top SEO when pages are served as fast, server-rendered or pre-built static HTML with clean canonical URLs and structured data. Static site generators win on speed and uptime by default because every page is pre-rendered HTML at the CDN edge."
+++

**Choose a Static Site Generator (Zola or Astro) when developers own the content, changes go through Git, and you want zero runtime servers, sub-second builds, and maximum security.** **Choose a Headless CMS when non-technical editors need a browser UI, draft previews, role-based approvals, scheduled publishing, or structured content shared across multiple apps and sites.**

We build and run **both** in this workspace: `404human.dev` runs on **Zola** (a single Rust binary, zero runtime database), our product docs run on **Astro Starlight**, and [Colophon CMS](@/colophon/_index.md) is our Rust + Svelte headless CMS built specifically for the moment Git-only workflows stop scaling.

## Headless CMS vs Static Site Generator at a glance

| Dimension | Static Site Generator (Zola / Astro) | Headless CMS (e.g., Colophon, Strapi, Sanity) |
|---|---|---|
| **Authoring workflow** | Markdown + Git commits + pull requests | Browser Studio UI with drafts, roles, and validation |
| **Runtime attack surface** | Near zero (static HTML/CSS on a CDN) | Live API + database + auth (needs patching, rate limits, backups) |
| **Scheduled publishing** | Needs external CI cron rebuilds | Built-in scheduler (publishes at exact timestamp without redeploying code) |
| **Non-developer editors** | High friction (Git, Markdown syntax, frontmatter errors) | First-class (form fields, media library, live previews) |
| **Multi-channel reuse** | Awkward (content is tied to one repo's build) | One structured API feeds web, mobile, docs, and newsletters |
| **Hosting cost & speed** | Free / unlimited on Cloudflare Pages; instant CDN TTFB | VPS + Postgres + CDN caching for public reads |

## Headless CMS architecture + Astro CMS (the hybrid pattern)

This doesn't have to be an all-or-nothing choice. In fact, the strongest modern **headless CMS architecture**—and the exact **Astro CMS** pattern we run for Colophon's own site—combines both:

```text
Editors / AI (MCP drafts) ──► Headless CMS (Postgres + Studio + Releases)
                                      │
                           Webhook on publish (numbered release)
                                      ▼
                       Astro / Zola Static Build ──► CDN Edge HTML
```

1. **Author and govern content in a Headless CMS** (drafts, schema validation, scheduled publish, audit history, and safe AI draft proposals via MCP).
2. **Trigger a static rebuild or cache purge on publish** (via a transactional outbox + webhook to [Durable Runner](@/durable-runner/_index.md) or Cloudflare Pages—see [how draft preview actually works on a static Astro site](@/posts/static-site-draft-previews-astro-cloudflare-headless-cms.md)).
3. **Serve public readers fast static HTML/cached JSON at the edge**, so a traffic spike never hits your CMS database. (For the full system diagram, see [Headless CMS architecture diagram](@/posts/headless-cms-architecture-diagram.md).)

## When to choose which

**Choose a Static Site Generator (Zola / Astro) if:**
- You are building a developer portfolio, engineering blog, or technical docs where writers are comfortable in Git.
- You want `zola build` in 200 ms, zero database operations, and a site that can never go down from a Postgres outage.
- You rarely need non-engineers editing copy or scheduling releases.

**Choose a Headless CMS if:**
- Marketing, editorial, or support teams need to edit pages, upload media, preview drafts, and schedule launches without opening a pull request.
- You need strict role permissions (editor vs publisher), approval gates, or audit logs proving what was live at a given timestamp.
- Multiple frontends (marketing site, app dashboard, mobile client) consume the same structured content.

## Frequently asked questions

**Can you pair Astro with a headless CMS?**
Yes—pairing an Astro static site generator with a headless CMS is one of the strongest modern architectures. Editors write and preview drafts in the CMS Studio, publishing triggers a webhook rebuild or edge cache purge, and public visitors get instant static HTML from a CDN with zero database queries on page load.

**What is the main difference between a headless CMS and a static site generator?**
A static site generator (like Zola, Astro, or Hugo) compiles Markdown/data files into plain HTML at build time with no runtime backend. A headless CMS stores structured content in a database behind a browser editor and exposes it over REST/GraphQL APIs to one or more frontends.

**Is a static site generator better for SEO than a headless CMS?**
Both can achieve top SEO when pages are served as fast, server-rendered or pre-built static HTML with clean canonical URLs and structured data. Static site generators win on speed and uptime by default because every page is pre-rendered HTML at the CDN edge.
