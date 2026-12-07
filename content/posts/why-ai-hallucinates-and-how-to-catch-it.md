+++
title = "Why AI makes things up (and 6 habits to catch it fast)"
description = "Why chatbots invent fake facts with complete confidence, which questions trigger mistakes most often, and six practical ways to verify answers."
date = 2026-12-04T09:30:00-05:00

[taxonomies]
tags = ["ai", "reliability"]

[extra]
noindex = true
kind = "guide"
related = ["how-to-write-better-ai-prompts", "llms-as-lossy-text-compression-in-parameters", "why-llms-see-tokens-instead-of-letters-bpe"]

[[extra.faqs]]
q = "Why does AI sound 100% confident when it is completely wrong?"
a = "Because language models predict the most plausible next word in a confident, helpful style—they do not have a built-in truth meter that dims their tone when they are guessing. Polished grammar and factual accuracy are two completely separate things."

[[extra.faqs]]
q = "Does turning on web search completely stop AI hallucinations?"
a = "It helps a lot for recent news, prices, and specific facts, but it does not eliminate mistakes. An AI can still misread a search snippet, mix up two similar products, or summarize an outdated webpage as if it were current. Always click the cited link when the answer matters."

[[extra.faqs]]
q = "What kinds of questions make AI hallucinate the most?"
a = "Exact quotes, legal citations, specific version numbers, obscure dates, phone numbers, URLs, live prices, and questions about private or local facts that were never in its training data."
+++

A friend recently used a chatbot to check whether a local museum was open on Monday evening. The chatbot gave a warm, detailed answer: *"Yes, it stays open until 8:00 PM on Mondays for free community night!"* They drove thirty minutes across town and found a locked gate and a sign saying **Closed Mondays**.

That is an **AI hallucination**—a fancy word for a very simple behavior: **guessing a plausible-sounding answer when the model does not actually know.**

Once you understand *why* it happens, it becomes much easier to spot in five seconds before it wastes your afternoon (or ruins a work email).

## The mental model: a blurry photocopy, not a database

When you look up a phone number in your contacts app, the phone reads an exact row from a database. It either finds the exact number or shows nothing.

A Large Language Model (LLM) does not store a clean database of facts. During training, it compresses billions of pages of text into mathematical weights—more like a **compressed, slightly blurry JPEG of the internet** than a filing cabinet (if you want the deeper technical version, see [how LLMs compress text into parameters](@/posts/llms-as-lossy-text-compression-in-parameters.md)).

When you ask a question, the model writes its answer one chunk—called a **token**—at a time, picking whatever sounds most likely to come next (see [why LLMs see tokens instead of letters](@/posts/why-llms-see-tokens-instead-of-letters-bpe.md)).

- For huge, famous facts (*"What is the capital of France?"*), that pattern showed up millions of times, so the compressed memory is rock-solid.
- For narrow, changing, or specific facts (*"Is this small museum open on Monday?"* or *"What exact clause is in section 14(b)?"*), the blurry memory fills in the blank with whatever *sounds* normal for a museum or contract.

Worse: the model uses the **exact same smooth, polite tone** whether it is reciting a famous fact or guessing out of thin air.

## Where AI is reliable vs. where it loves to invent things

| Task type | Hallucination risk | Why |
|---|---|---|
| **Explaining well-known concepts** (how interest works, grammar rules) | Low | Repeated thousands of times in training data |
| **Rewriting or summarizing text *you pasted in*** | Low–Medium | The facts are right in front of it (still check numbers) |
| **Live facts** (hours, flight rules, prices, current laws, software versions) | **High** | Changes faster than training cutoffs; search snippets can be stale |
| **Exact citations** (book page numbers, court cases, academic papers, URLs) | **Very high** | Looks easy to imitate ("Smith et al., 2021") even when totally fictional |
| **Precise math, counting letters, or long tables** | **High** | Token prediction is not a calculator unless the tool actually runs code |
| **Private or local details** (your company policy, local permit rules) | **Very high** | The model has never seen your internal document unless you gave it one |

In our own local testing with an 8-billion-parameter model connected to tools, the model once confidently invented a server port number for a project simply because the lookup tool had not returned one. Even technical setups need explicit rules forbidding invented facts.

## Six everyday habits to catch hallucinations fast

### 1. Supply the source instead of testing the model's memory
Instead of asking *"What is my credit card's rental car insurance limit?"*, copy-paste the two paragraphs from your card's benefits PDF and ask *"Based ONLY on the text below, what is the coverage limit and what is excluded?"*

Giving the AI the exact source shifts it from **guessing from blurry memory** to **reading what is on the page**.

### 2. Ask for quotes from the pasted text
When summarizing a long contract, medical note, or policy, add: *"For every point you list, include the exact short quote from the document that proves it."*

If the model cannot quote the sentence, you know immediately it is inferring or guessing.

### 3. Click the actual citation link
When ChatGPT, Claude, or Perplexity browses the web and shows little numbered links `[1]` `[2]`, do not treat the presence of a blue link as proof. Click it for anything involving money, health, travel, or work. Sometimes the cited page actually says the opposite, is from 2019, or talks about a different country.

### 4. Beware of leading questions
Chatbots are eager to agree with you. If you ask *"Why did Einstein say compound interest is the 8th wonder of the world in his 1938 speech?"*, the model will often play along and invent details about a 1938 speech that never happened.

Ask neutrally instead: *"Is there verified evidence that Einstein said this quote, or is it misattributed?"*

### 5. Use a real calculator (or ask the AI to run code) for numbers
Never trust mental math written purely as prose in a chat reply—especially when summing a column of expenses, splitting a bill, or checking percentages. Either verify in a spreadsheet/calculator, or use a mode that executes Python code and shows you the calculation.

### 6. Run the "Two-Second Stakes Test"
Before trusting any AI answer, ask yourself one quick question: **"What happens if this sentence is wrong?"**

- **Low stakes** (dinner ideas, rewording a friendly text, explaining an analogy): no verification needed—just read it and go.
- **Medium stakes** (buying gear, planning travel, sending a client email): spot-check the 2 or 3 load-bearing facts (price, date, address, number).
- **High stakes** (medical symptoms, legal rights, tax filings, financial transfers, security settings): use the AI to understand vocabulary and prepare smarter questions, then verify every decision with an official source or qualified human.

## Frequently asked questions

**Why does AI sound 100% confident when it is completely wrong?**
Because language models predict the most plausible next word in a confident, helpful style—they do not have a built-in truth meter that dims their tone when they are guessing. Polished grammar and factual accuracy are two completely separate things.

**Does turning on web search completely stop AI hallucinations?**
It helps a lot for recent news, prices, and specific facts, but it does not eliminate mistakes. An AI can still misread a search snippet, mix up two similar products, or summarize an outdated webpage as if it were current. Always click the cited link when the answer matters.

**What kinds of questions make AI hallucinate the most?**
Exact quotes, legal citations, specific version numbers, obscure dates, phone numbers, URLs, live prices, and questions about private or local facts that were never in its training data.
