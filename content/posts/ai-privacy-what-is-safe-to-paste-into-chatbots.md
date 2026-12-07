+++
title = "AI privacy in plain English: what is safe to paste into a chatbot"
description = "A practical green/yellow/red guide to pasting personal or work info into ChatGPT or Claude, how privacy settings work, and when to run AI locally."
date = 2026-12-04T09:15:00-05:00

[taxonomies]
tags = ["ai", "security"]

[extra]
noindex = true
seo_title = "AI Privacy Explained: What Is Safe to Paste Into Chatbots"
kind = "guide"
related = ["running-local-llms-ollama-qwen-guide", "how-to-write-better-ai-prompts", "why-ai-hallucinates-and-how-to-catch-it"]

[[extra.faqs]]
q = "If I turn off 'Improve the model for everyone', is my chat completely private?"
a = "Turning off training stops the provider from using your chats to train future models, which is worth doing right away. However, the company still processes your text on its servers and usually keeps short-term logs (often up to 30 days) for abuse and safety monitoring. It is much better, not identical to keeping a file strictly on your own laptop."

[[extra.faqs]]
q = "Can I paste a contract or medical report if I remove names first?"
a = "Usually yes—redacting names, account numbers, addresses, and unique identifiers turns a sensitive document into a generic one while still letting the AI explain confusing clauses or lab terms. Just double-check headers, footers, and attachments for hidden identifiers."

[[extra.faqs]]
q = "What is the safest option if I never want sensitive files to leave my computer?"
a = "Run an open-weight local model directly on your own laptop using a tool like Ollama. Once the model file is downloaded, it works completely offline—nothing you paste ever leaves your machine."
+++

At some point, almost everyone pauses with their fingers hovering over `Ctrl+V`. You have a medical lab result, a rental lease, a client spreadsheet, or a draft resignation letter on your clipboard, and you wonder: **Wait—is it actually safe to paste this into ChatGPT or Claude?**

Most answers online swing between two useless extremes: *"never put anything personal online ever"* or *"don't worry, nobody is reading your chats."* Neither helps you make a real decision on a Tuesday afternoon.

Here is a plain-English traffic-light guide you can actually use.

## What happens when you press Send

When you use a cloud chatbot, your message travels over an encrypted connection to the AI company's servers, gets read by the model, and—depending on your plan and settings—may be:

1. **Saved in your chat history** so you can see it later on your phone or laptop.
2. **Kept in temporary safety logs** (commonly up to ~30 days, even in "temporary chat" modes) to catch abuse or bugs.
3. **Used to train future models** on some free or default consumer plans unless you opt out—which can also involve human reviewers reading sampled chats.

That does *not* mean someone is live-streaming your screen. It *does* mean you should treat a consumer cloud chat roughly the way you treat sending an email through a free email provider: fine for normal life, reckless for raw passwords or someone else's private records.

## The Green / Yellow / Red guide

| Zone | Examples | What to do |
|---|---|---|
| **Green (Safe to paste)** | Public articles, study notes, generic emails, coding questions, brainstorming, travel plans, recipes | Paste freely |
| **Yellow (Clean it first)** | Personal leases, job offers, medical explanations, company drafts, household budgets | **Strip identifying details first** (names, SSNs, account numbers, exact company/client names), then paste |
| **Red (Do NOT paste into consumer cloud AI)** | Passwords, API keys, bank logins, credit card numbers, government IDs, client/patient data under NDA or HIPAA, unreleased trade secrets | Never paste into a free/personal chatbot. Use an approved enterprise workspace—or a **local offline model** on your own machine |

## The 30-second redaction habit (for Yellow documents)

Nine times out of ten, the AI does **not** need the private details to help you. It only needs the structure and wording.

Suppose you want help understanding a scary-looking clause in a freelance contract or a lab test result:

**Instead of pasting:**
```text
Agreement between Acme Logistics LLC (142 Oak St, Austin TX) and Priya Sharma
(SSN last 4: 8821, Bank Routing 021000021) for $14,500...
```

**Paste this:**
```text
Agreement between [CLIENT] and [CONTRACTOR] for [$15,000].
Explain section 8 (Indemnification) below in plain English and flag anything unusual:
[paste only section 8]
```

You get the **exact same helpful explanation** while sending zero identifying information.

Watch out for **screenshots and PDF uploads**, too—people often redact the body text and forget that their full name, address, or account number is sitting in the top corner of the PDF header.

## Three privacy settings worth checking right now (takes 2 minutes)

Whatever cloud chatbot you use, open its **Settings → Data Controls / Privacy** page once and check three things:

1. **Model training toggle:** Turn off *"Improve the model for everyone"* (or equivalent) if you prefer your chats not to be used for training or human review.
2. **Temporary / Incognito chat:** Use it for sensitive one-off questions you do not want sitting in your searchable chat sidebar forever.
3. **Work vs. personal accounts:** Never paste employer or client files into your personal free account. Paid business/enterprise plans (and developer APIs) typically have stricter zero-training contractual terms—check your workplace policy first.

## When you want true 100% privacy: run AI locally

If you regularly work with sensitive documents—tax spreadsheets, private journals, client contracts, or proprietary code—there is a clean alternative that most everyday users do not realize has become easy: **running an AI model right on your own laptop.**

Tools like **Ollama** let you download a capable open model (such as Qwen or Llama) onto a modern Mac or PC with 16 GB+ of RAM. Once downloaded, you can unplug your Wi-Fi and it still works—not a single byte leaves your desk.

Local models are not quite as strong as the biggest cloud frontier models on ultra-hard reasoning, but for summarizing private PDFs, drafting sensitive emails, and explaining contracts, they are already more than good enough. If you want to try setting one up in ten minutes, see our step-by-step guide to [running local LLMs with Ollama and Qwen](@/posts/running-local-llms-ollama-qwen-guide.md).

## Frequently asked questions

**If I turn off "Improve the model for everyone", is my chat completely private?**
Turning off training stops the provider from using your chats to train future models, which is worth doing right away. However, the company still processes your text on its servers and usually keeps short-term logs (often up to 30 days) for abuse and safety monitoring. It is much better, not identical to keeping a file strictly on your own laptop.

**Can I paste a contract or medical report if I remove names first?**
Usually yes—redacting names, account numbers, addresses, and unique identifiers turns a sensitive document into a generic one while still letting the AI explain confusing clauses or lab terms. Just double-check headers, footers, and attachments for hidden identifiers.

**What is the safest option if I never want sensitive files to leave my computer?**
Run an open-weight local model directly on your own laptop using a tool like Ollama. Once the model file is downloaded, it works completely offline—nothing you paste ever leaves your machine.
