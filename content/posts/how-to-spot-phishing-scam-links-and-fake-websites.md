+++
title = "How to spot phishing emails and fake websites in 30 seconds"
description = "How to read a web address from right to left, why the HTTPS padlock does not guarantee safety, and four quick checks that stop almost every everyday scam."
date = 2026-12-04T10:30:00-05:00

[taxonomies]
tags = ["security", "web"]

[extra]
kind = "guide"
related = ["passwords-2fa-and-passkeys-explained", "how-websites-work-domains-dns-hosting-https", "email-deliverability-spf-dkim-dmarc-explained"]

[[extra.faqs]]
q = "If a website starts with https:// and shows a padlock, is it safe?"
a = "No. HTTPS only means your connection to that server is encrypted so strangers on Wi-Fi cannot eavesdrop. Anyone—including a scammer—can get a free HTTPS certificate for a fake domain in two minutes. Always verify the actual domain name."

[[extra.faqs]]
q = "How can I tell which part of a long URL is the real website?"
a = "Find the first single slash after https://, then read the last two words before that slash (the root domain). In https://paypal.com.account-verify.net/login, the real owner is account-verify.net—not paypal.com."

[[extra.faqs]]
q = "What is the safest thing to do when I get an urgent text or email from my bank?"
a = "Never click the link or call the phone number inside the message. Close it, open your bank's official app or type the bank's address yourself (or call the number printed on the back of your physical card), and check your alerts there."
+++

Scam emails used to be easy to spot—misspelled sentences, blurry logos, and princes offering millions of dollars. Today, AI writes flawless English, copies your bank's exact logo, and even matches the layout of real delivery or payroll alerts.

You cannot rely on "does this email look professional?" anymore. Instead, rely on **four fast mechanical checks** that scammers cannot easily fake.

## Check 1: Read the web address from right to left

This is the single highest-value internet skill most people were never taught.

In any web link, everything **before** the first single `/` tells you **who actually owns the site**, and the true owner is always on the **right side** right before that slash:

```text
https://  paypal.com . account-verify.net  /login
          ▲            ▲                     ▲
     fake prefix   THE REAL OWNER         page path
   (anyone can     (scammer's domain)
    type this!)
```

Compare these three links:

| Link | Who actually owns it? | Real or fake? |
|---|---|---|
| `https://secure.chase.com/alerts` | `chase.com` | **Real** (`secure` is a subdomain of `chase.com`) |
| `https://chase.com.alert-center.co/login` | `alert-center.co` | **Fake** (`chase.com` is just text in front) |
| `https://chase-security-alerts.com/login` | `chase-security-alerts.com` | **Fake** (a hyphenated lookalike domain) |

On a laptop, **hover your mouse over the button or link** without clicking and look at the bottom corner of your browser. On a phone, **press and hold** the link to preview the true URL before opening it.

## Check 2: Ignore the HTTPS padlock as a trust badge

Many people still believe *"if it has `https://` and a padlock, it's legit."* That stopped being true years ago.

As explained in [how websites actually work](@/posts/how-websites-work-domains-dns-hosting-https.md), HTTPS only guarantees an **encrypted pipe** between you and whatever domain is in the address bar. Scammers get free HTTPS certificates for fake websites automatically in sixty seconds. A padlock on `amazon-refund-help.net` just means you are talking privately to a scammer.

## Check 3: Spot the emotional trigger (urgency + consequence)

Almost every successful scam tries to rush you past your normal judgment using one of four scripts:

- **Fear:** *"Your bank account will be locked in 2 hours unless you verify now."*
- **Authority:** *"Hi, I'm in a meeting—can you grab 4 gift cards for a client right now?"* (pretending to be your boss)
- **Routine distraction:** *"Your package couldn't be delivered—pay $1.99 redelivery fee."*
- **Unexpected reward:** *"You have an unclaimed tax refund / toll credit—click to claim."*

Notice the pattern: **any message trying to make you panic or act within 5 minutes is a red flag.** Real banks and government offices will still be there after you take a breath.

## Check 4: Use the "Side Door" rule (the silver bullet)

When you get a scary alert about your bank, Apple ID, Netflix, delivery, or boss—**do not click the link, do not scan the QR code, and do not call the phone number inside that message.**

Use the side door instead:

1. Close the email or text.
2. Open your browser or official app yourself (or flip over your physical bank card and call the number printed on the back).
3. Log in normally and check your notifications.

If the alert is real, it will be waiting for you right inside your real account. If nothing is there, delete the message and move on.

## Three modern twists to watch out for

- **QR codes on parking meters, bills, or emails ("quishing"):** A QR code is just a hidden link you cannot read with your eyes. Preview the domain carefully before typing any password or card number.
- **Fake "from" names on email:** Anyone can set their display name to `Apple Support` while the actual sender address is `support-8841@random-mail.org`. Always tap/expand the sender name to see the real email address behind it.
- **Voice-cloned "family emergency" calls:** If someone calls sounding like a relative begging for urgent wire transfers or gift cards, hang up and call them back on their real saved number—or ask one simple question only the real person would know.

Pair these four habits with a **password manager and passkeys** (which refuse to autofill on fake domains—see [passwords, 2FA, and passkeys in plain English](@/posts/passwords-2fa-and-passkeys-explained.md)), and you become dramatically harder to trick than 99% of targets online.

## Frequently asked questions

**If a website starts with `https://` and shows a padlock, is it safe?**
No. HTTPS only means your connection to that server is encrypted so strangers on Wi-Fi cannot eavesdrop. Anyone—including a scammer—can get a free HTTPS certificate for a fake domain in two minutes. Always verify the actual domain name.

**How can I tell which part of a long URL is the real website?**
Find the first single slash after `https://`, then read the last two words before that slash (the root domain). In `https://paypal.com.account-verify.net/login`, the real owner is `account-verify.net`—not `paypal.com`.

**What is the safest thing to do when I get an urgent text or email from my bank?**
Never click the link or call the phone number inside the message. Close it, open your bank's official app or type the bank's address yourself (or call the number printed on the back of your physical card), and check your alerts there.
