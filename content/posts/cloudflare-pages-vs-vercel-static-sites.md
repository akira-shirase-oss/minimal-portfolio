+++
title = "Cloudflare Pages vs Vercel for static sites and docs"
description = "Cloudflare Pages vs Vercel for static sites and docs: unlimited bandwidth, copy-ready _headers CSP/HSTS, wrangler CLI deploys, and live curl checks."
date = 2026-11-23T13:15:00-05:00
updated = 2026-12-05

[taxonomies]
tags = ["architecture", "security", "web"]

[extra]
kind = "guide"
related = ["headless-cms-vs-static-site-generator", "self-hosting-web-apps-vps-caddy-systemd-neon-cloudflare", "vps-vs-serverless-cloudflare-workers"]

[[extra.faqs]]
q = "Is Cloudflare Pages better than Vercel for static sites and documentation?"
a = "For static sites, blogs, and docs built with Zola, Hugo, or Astro, Cloudflare Pages offers unlimited free bandwidth, direct static _headers for strict CSP/HSTS/noindex control, commercial use on the free tier, and deterministic CLI deploys via wrangler."

[[extra.faqs]]
q = "How do you prevent pages.dev preview domains from hurting SEO?"
a = "Add an X-Robots-Tag: noindex rule for https://:project.pages.dev/* and https://:version.:project.pages.dev/* in static/_headers alongside <link rel=\"canonical\"> pointing to your custom domain."

[[extra.faqs]]
q = "When should you choose Vercel over Cloudflare Pages?"
a = "Choose Vercel if your app relies on Next.js App Router SSR, Server Actions, Incremental Static Regeneration (ISR), or Vercel's PR preview collaboration toolbar."

[[extra.faqs]]
q = "How do you compute a sha256 CSP hash for a small inline script on Cloudflare Pages?"
a = "Hash the exact bytes inside your <script>...</script> tag with openssl dgst -sha256 -binary | openssl base64 and put 'sha256-<hash>' in script-src inside static/_headers—avoiding 'unsafe-inline' completely."
+++

**Choose Cloudflare Pages for static blogs, portfolios, product landing pages, and Astro/Zola/Hugo documentation sites.** You get unlimited static bandwidth on the free and paid plans, commercial-friendly terms, plain-text `_headers` and `_redirects` files for strict HTTP security hygiene, and deterministic CLI uploads (`wrangler pages deploy`). **Choose Vercel when your site is a Next.js App Router application relying heavily on SSR, Server Actions, Incremental Static Regeneration (ISR), or Vercel's PR preview toolbar.**

This site (`404human.dev`), our product landing pages (`colophon.404human.dev`, `durable-runner-landing`), and all of our Astro Starlight docs sites deploy to **Cloudflare Pages**. Here is the real comparison, the exact `static/_headers` vs. `vercel.json` configs we ship, and how to verify your live HTTP security headers and preview-domain `noindex` rules.

## Cloudflare Pages vs. Vercel at a glance

| Dimension | Cloudflare Pages | Vercel |
|---|---|---|
| **Static bandwidth** | **Unlimited** (free & paid) | Metered (100 GB/mo free, then paid overages) |
| **Commercial use on free tier** | **Allowed** | Restricted to non-commercial Hobby accounts (commercial requires Pro per seat) |
| **Security headers (`CSP`, `HSTS`, `noindex`)** | Plain `static/_headers` file in build output | `vercel.json` `headers` array |
| **301/302 Redirects** | Plain `static/_redirects` file | `vercel.json` `redirects` array or Next.js config |
| **Deterministic local build → upload** | `zola build && wrangler pages deploy public` uploads exact verified bytes | Optimized around Git-push cloud builds (CLI deploy also supported) |
| **Next.js SSR / ISR / Server Actions** | Limited / adapter-dependent | **First-class native platform** |
| **DNS, WAF & Caching** | Native same-dashboard integration with Cloudflare DNS/WAF | External DNS or Vercel DNS |

## Side-by-side security headers: `static/_headers` vs. `vercel.json`

Two things matter enormously for static sites and SEO: **strict HTTP security headers** (including a hash-based CSP with zero `'unsafe-inline'` scripts) and **preventing duplicate-domain indexing** on `*.pages.dev`, `www.`, or `*.vercel.app`.

### Cloudflare Pages (`static/_headers` + `static/_redirects`)

This is adapted directly from the live `_headers` file shipped on `404human.dev`:

```text
# static/_headers — shipped directly inside public/_headers
/*
  X-Content-Type-Options: nosniff
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()
  Referrer-Policy: strict-origin-when-cross-origin
  X-Frame-Options: DENY
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  Content-Security-Policy: default-src 'none'; script-src 'self' 'sha256-YOUR_SCRIPT_HASH='; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'

# Keep www. and Cloudflare's *.pages.dev preview hosts out of search results
https://www.example.com/*
  X-Robots-Tag: noindex
https://:project.pages.dev/*
  X-Robots-Tag: noindex
https://:version.:project.pages.dev/*
  X-Robots-Tag: noindex

# Long-lived immutable caching for content-hashed CSS/JS assets
/_app/immutable/*
  Cache-Control: public, max-age=31536000, immutable
/fonts/*
  Cache-Control: public, max-age=2592000
```

And permanent 301 redirects live cleanly in `static/_redirects` (so old URLs return real HTTP `301`s instead of HTML `<meta http-equiv="refresh">` stubs):

```text
/old-blog-slug/  /posts/new-blog-slug/  301
```

### Vercel equivalent (`vercel.json`)

```json
{
  "headers": [
    {
      "source": "/(.*)",
      "headers": [
        { "key": "X-Content-Type-Options", "value": "nosniff" },
        { "key": "X-Frame-Options", "value": "DENY" },
        { "key": "Referrer-Policy", "value": "strict-origin-when-cross-origin" },
        { "key": "Strict-Transport-Security", "value": "max-age=31536000; includeSubDomains" }
      ]
    },
    {
      "source": "/fonts/(.*)",
      "headers": [
        { "key": "Cache-Control", "value": "public, max-age=2592000" }
      ]
    }
  ],
  "redirects": [
    { "source": "/old-blog-slug", "destination": "/posts/new-blog-slug/", "permanent": true }
  ]
}
```

## Three real operational failure modes that decided our choice

### 1. Viral Hacker News / Reddit bandwidth spikes
A popular post-mortem or benchmark write-up with screenshots can easily push 200–500 GB of static traffic over a single weekend. On a metered static host, a good traffic day triggers overage alerts or site pauses. On Cloudflare Pages, static bandwidth is unlimited—pair it with an always-on VPS for dynamic APIs ([Single VPS vs Serverless](@/posts/vps-vs-serverless-cloudflare-workers.md)) and traffic spikes cost $0 extra.

### 2. Competing Git-triggered deploys vs. verified local uploads
Before moving `404human.dev` to Cloudflare Pages, GitHub Pages occasionally launched two competing builds on back-to-back pushes and published the stale one. With Cloudflare Pages direct upload, our local/CI pipeline builds with our pinned Zola binary, runs contrast + link + SEO gates, and uploads the exact verified `public/` directory:

```bash
# Build, verify every gate locally, then upload exact checked artifacts
zola check --skip-external-links
zola build
node tools/check-contrast.mjs public/style.css
node tools/check-seo.mjs

wrangler pages deploy public \
  --project-name my-static-site \
  --branch main \
  --commit-hash "$(git rev-parse HEAD)" \
  --commit-message "$(git log -1 --format=%s)"
```

### 3. Duplicate-content indexing on preview domains
If Google indexes both `https://example.com/posts/guide/` and `https://my-project.pages.dev/posts/guide/`, your search authority splits across two domains. Putting `X-Robots-Tag: noindex` in `static/_headers` for `*.pages.dev` and `www.`—combined with `<link rel="canonical">` on every page—locks search engines strictly to your primary apex domain.

## Computing hash-based CSP without `'unsafe-inline'`

Many static sites weaken their `Content-Security-Policy` to `script-src 'self' 'unsafe-inline'` just because of a 20-line light/dark theme toggle. On Cloudflare Pages (and Vercel), you can keep strict CSP protection by hashing the exact inline script body and putting `'sha256-...'` in `_headers`:

```bash
# Compute the exact SHA-256 CSP hash of an inline <script> body
node -e '
  const fs = require("node:fs"), crypto = require("node:crypto");
  const html = fs.readFileSync("public/index.html", "utf8");
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  const hash = crypto.createHash("sha256").update(match[1], "utf8").digest("base64");
  console.log("sha256-" + hash);
'
```

Whenever you edit the inline toggle script, recompute that hash and update `static/_headers` (and add a CI check comparing the built HTML script hash against `static/_headers` so a forgotten hash never breaks your site's JavaScript silently!).

## When to choose which

- **Choose Cloudflare Pages** for Zola, Astro Starlight, Hugo, or SvelteKit `adapter-static` sites, commercial documentation portals, and any site where predictable $0 bandwidth and strict `_headers` security matter.
- **Choose Vercel** for Next.js App Router applications using Server Actions, ISR, Edge Middleware, or teams already paying for Vercel's preview-branch review workflow.

## Verify your live static deployment in 10 seconds

Never assume `_headers` or CSP parsed cleanly until you inspect the live edge response:

```bash
# 1. Confirm live apex returns 200 + strict HSTS, CSP, X-Frame-Options, and NO noindex
curl -sI https://404human.dev/ | grep -iE '^(http/|content-security-policy|strict-transport|x-frame|x-robots-tag)'

# 2. Confirm *.pages.dev preview domain explicitly returns X-Robots-Tag: noindex
curl -sI https://akira-shirase-oss.pages.dev/ | grep -iE '^(http/|x-robots-tag)'
```

*(Building a marketing site or docs backed by a CMS? Read [Headless CMS vs Static Site Generator (Astro, Zola, Hugo)](@/posts/headless-cms-vs-static-site-generator.md) and [Self-hosting web apps on one VPS](@/posts/self-hosting-web-apps-vps-caddy-systemd-neon-cloudflare.md).)*

## Frequently asked questions

**Is Cloudflare Pages better than Vercel for static sites and documentation?**
For static sites, blogs, and docs built with Zola, Hugo, or Astro, Cloudflare Pages offers unlimited free bandwidth, direct static `_headers` for strict CSP/HSTS/`noindex` control, commercial use on the free tier, and deterministic CLI deploys via `wrangler`.

**How do you prevent `pages.dev` preview domains from hurting SEO?**
Add an `X-Robots-Tag: noindex` rule for `https://:project.pages.dev/*` and `https://:version.:project.pages.dev/*` in `static/_headers` alongside `<link rel="canonical">` pointing to your custom domain.

**When should you choose Vercel over Cloudflare Pages?**
Choose Vercel if your app relies on Next.js App Router SSR, Server Actions, Incremental Static Regeneration (ISR), or Vercel's PR preview collaboration toolbar.

**How do you compute a `sha256` CSP hash for a small inline script on Cloudflare Pages?**
Hash the exact bytes inside your `<script>...</script>` tag with `openssl dgst -sha256 -binary | openssl base64` and put `'sha256-<hash>'` in `script-src` inside `static/_headers`—avoiding `'unsafe-inline'` completely.
