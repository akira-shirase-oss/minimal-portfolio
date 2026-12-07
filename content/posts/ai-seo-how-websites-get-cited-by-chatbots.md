+++
title = "AI SEO in plain English: how websites get cited by ChatGPT and Claude"
description = "How AI search tools actually read and cite websites, what helps versus what is hype, and a practical checklist any site owner can run."
date = 2026-12-04T10:15:00-05:00

[taxonomies]
tags = ["seo", "ai", "web"]

[extra]
noindex = true
seo_title = "AI SEO Guide: How Websites Get Cited by ChatGPT & Claude"
kind = "guide"
related = ["what-is-llms-txt-and-how-to-write-one", "how-websites-work-domains-dns-hosting-https", "headless-cms-vs-static-site-generator"]

[[extra.faqs]]
q = "Is AI SEO completely different from normal Google SEO?"
a = "No. About 80% of AI SEO is the same foundation as good classic SEO: fast pages, plain readable text, clear answers, honest facts, and pages that search engines can crawl without errors. The main shift is that AI tools pull short, self-contained passages and cite sources rather than just showing ten blue links."

[[extra.faqs]]
q = "Will adding llms.txt automatically make ChatGPT recommend my website?"
a = "No. An llms.txt file is a helpful table of contents for AI assistants and developer tools, not a ranking hack. If your pages are thin, slow, blocked by robots.txt, or full of vague marketing fluff, no single file will make answer engines cite you."

[[extra.faqs]]
q = "Why do AI search engines ignore some good websites?"
a = "The three most common technical reasons are blocking search or AI bots in robots.txt or a firewall, hiding page text behind client-side JavaScript that lightweight fetchers do not run, and burying the actual answer under long intros or pop-ups."
+++

Ask a friend where they searched for their last laptop recommendation, plumbing fix, or tax question. Half the time, the answer is no longer Google's ten blue links—it is ChatGPT, Claude, Perplexity, or Google's AI Overview at the top of the page.

If you run a blog, a small business website, or a documentation site, that shift raises a fair question: **how do you get an AI assistant to actually read, understand, and cite your pages?**

You will see people sell this under three buzzwords—**AI SEO**, **GEO** (Generative Engine Optimization), and **AEO** (Answer Engine Optimization). Strip away the acronyms and the mechanics are surprisingly straightforward.

## How AI search actually finds your site

Think of an AI assistant answering a question as a hurried researcher with two notebooks:

1. **Memory (training data):** Patterns the model learned months ago when it was trained on public web text. You cannot edit this overnight.
2. **Live lookup (search + fetch):** When you ask a fresh or specific question, the assistant queries a search index (like Bing, Google, or its own crawler), opens a few top pages, reads the raw text, and stitches an answer together with citation links.

```text
User asks a question
        │
        ▼
AI queries a search index  ──► picks top candidate URLs
        │
        ▼
Fetcher downloads the page ──► reads plain HTML text (often without running heavy JS)
        │
        ▼
Model extracts clear facts ──► writes answer + cites the clearest source
```

That middle box is where most websites quietly lose. You do not need secret tricks—you need your page to be **easy to find, easy to read without a full browser, and clear enough to quote in one or two sentences.**

## Classic SEO vs. AI SEO: what actually changed

| Area | Classic Google SEO | AI SEO (ChatGPT, Perplexity, AI Overviews) |
|---|---|---|
| **Unit of value** | Ranking a whole page for a keyword | Giving a clear, quotable answer to a specific question |
| **How readers arrive** | Scanning titles and clicking links | Reading a summary first, then clicking citations to verify or go deeper |
| **Writing style** | Often padded with long intros to hit word counts | Direct answer near the top, clear headings, concrete tables and examples |
| **Technical bottleneck** | Slow mobile pages, broken links | Heavy JavaScript rendering, accidental bot blocks, missing dates or author info |
| **Trust signal** | Backlinks and domain history | Original numbers, named sources, clear authorship, consistent facts across the web |

Notice the good news: **nothing here hurts human readers.** In fact, everything AI answer engines prefer—clear structure, fast plain HTML, honest numbers, no 800-word recipe backstory before the ingredients—is exactly what humans have wanted for twenty years.

## Five things that actually help you get cited

### 1. Answer the question in the first paragraph
When a fetcher grabs your page, it does not admire your suspenseful storytelling. Put the direct, plain-English answer right under the title or the matching heading, then explain the nuance, edge cases, and examples underneath.

If a heading asks a real question people type ("Does X work without Y?"), make the very first sentence after that heading a standalone answer that still makes sense if quoted by itself.

### 2. Serve real HTML, not an empty JavaScript shell
Many AI crawlers and lightweight fetchers do **not** spin up a full Chrome browser to execute giant JavaScript bundles. If your page ships a blank `<div id="root"></div>` and loads the article afterward from an API, a human sees a nice page while a bot sees almost nothing.

You can check this in ten seconds on your own site: right-click any page, click **View Page Source** (not Inspect), and search for a sentence from your article. If your words are not sitting right there in the raw HTML, switch to static generation or server-side rendering (SSR) for public pages (see [Headless CMS vs Static Site Generator](@/posts/headless-cms-vs-static-site-generator.md)).

### 3. Check `robots.txt` and your firewall
Lots of site owners accidentally lock AI search out while trying to stop scrapers, or leave a default firewall setting on that blocks non-browser fetchers.

- Open `https://yoursite.com/robots.txt` and see which crawlers you allow or disallow.
- Distinguish between **training crawlers** (which collect data to train future models) and **search/user fetchers** (which fetch a page right now because a real user asked a question—like `OAI-SearchBot`, `ChatGPT-User`, `Claude-SearchBot`, or `PerplexityBot`). You can block training while still allowing search citations if you prefer.
- Watch out for aggressive CDN "bot fight" rules that challenge automated HTTP requests before they even reach your HTML.

### 4. Add basic structured data (JSON-LD) and clean dates
**Structured data** (usually a small JSON-LD block in the `<head>` of your page) is like a neat label on the outside of a shipping box. Instead of making machines guess who wrote the article, when it was published, or where it sits on your site, you hand them clean fields:

- `Person` or `Organization`: who runs the site and links to your real profiles.
- `Article` / `BlogPosting`: title, description, author, `datePublished`, and `dateModified`.
- `BreadcrumbList`: where the page lives in your site structure.
- `FAQPage`: concise question-and-answer pairs when a page genuinely answers common questions.

This site generates those JSON-LD blocks automatically on every build, alongside `sitemap.xml`, a full-text RSS feed, canonical URLs, and an IndexNow ping for Bing and Yandex—all without a single third-party plugin.

### 5. Write things only you could write
AI models already know generic summaries of every common topic. If your article says the same five recycled bullet points as fifty other blogs, an answer engine has no reason to cite you specifically.

What earns citations—and human bookmarks—is **specificity**:

- A clear comparison table with real trade-offs instead of "it depends."
- Exact steps you actually tested, including what broke along the way.
- Concrete definitions and everyday analogies for confusing terms.
- Honest caveats ("this works for small sites; it breaks down above X").

## What is mostly hype right now

Be skeptical of anyone selling "guaranteed #1 ChatGPT rankings." Three myths show up constantly:

- **Myth 1: "Put hidden white text or prompt injections on your page to tell AI to recommend you."** Modern models and search pipelines increasingly detect and ignore prompt-injection tricks, and search engines treat hidden text as spam. It risks your real search visibility for zero durable upside.
- **Myth 2: "Just drop an `llms.txt` file on your site and you're done."** An `llms.txt` file is genuinely useful as a clean map of your site for AI tools (see [what `llms.txt` is and how to write one](@/posts/what-is-llms-txt-and-how-to-write-one.md)), but it does not replace readable pages, clear answers, or search indexing.
- **Myth 3: "Publish 500 AI-generated filler posts to flood the index."** Thin, repetitive content dilutes your site's usefulness and gives neither Google nor AI answer engines a distinct reason to quote you. Ten genuinely helpful guides beat five hundred generic rewrites.

## A 15-minute AI SEO audit for your own site

You do not need expensive SEO software to check the basics today:

1. **View Page Source** on your homepage and one article: confirm the headline and body text appear in the raw HTML.
2. **Open `/robots.txt` and `/sitemap.xml`:** confirm your important pages are listed and not accidentally blocked.
3. **Check your top paragraph:** does it answer the reader's main question clearly in plain English within the first 3–4 lines?
4. **Add one concrete table or checklist** to any comparison or how-to page so both humans and fetchers can scan key facts fast.
5. **Show clear authorship and dates:** say who wrote the page, why they know it, and when it was published or updated.
6. **Add canonical links and basic JSON-LD** so duplicates (`www.` vs non-`www.`) do not split your identity.
7. **Optionally add `/llms.txt`:** a short Markdown directory of your best pages so AI assistants can navigate your site without guessing.

None of these take a big engineering team. Most of them take an afternoon—and they make your website faster and clearer for every human visitor who lands on it, too.

## Frequently asked questions

**Is AI SEO completely different from normal Google SEO?**
No. About 80% of AI SEO is the same foundation as good classic SEO: fast pages, plain readable text, clear answers, honest facts, and pages that search engines can crawl without errors. The main shift is that AI tools pull short, self-contained passages and cite sources rather than just showing ten blue links.

**Will adding `llms.txt` automatically make ChatGPT recommend my website?**
No. An `llms.txt` file is a helpful table of contents for AI assistants and developer tools, not a ranking hack. If your pages are thin, slow, blocked by `robots.txt`, or full of vague marketing fluff, no single file will make answer engines cite you.

**Why do AI search engines ignore some good websites?**
The three most common technical reasons are blocking search or AI bots in `robots.txt` or a firewall, hiding page text behind client-side JavaScript that lightweight fetchers do not run, and burying the actual answer under long intros or pop-ups.
