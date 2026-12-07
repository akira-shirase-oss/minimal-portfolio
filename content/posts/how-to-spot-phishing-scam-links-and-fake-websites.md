+++
title = "How to spot phishing emails and fake websites in 30 seconds"
description = "How to read URLs right-to-left, inspect real email headers (SPF/DKIM/DMARC), catch punycode lookalikes, and stop phishing scams with 4 fast checks."
date = 2026-12-04T10:30:00-05:00
updated = 2026-12-05

[taxonomies]
tags = ["security", "web"]

[extra]
noindex = true
kind = "guide"
related = ["passwords-2fa-and-passkeys-explained", "email-deliverability-spf-dkim-dmarc-explained", "how-websites-work-domains-dns-hosting-https"]

[[extra.faqs]]
q = "If a website starts with https:// and shows a padlock, is it safe?"
a = "No. HTTPS only means your connection to that server is encrypted so strangers on Wi-Fi cannot eavesdrop. Anyone—including a scammer—can get a free HTTPS certificate for a fake domain in two minutes. Always verify the actual root domain name."

[[extra.faqs]]
q = "How can I tell which part of a long URL is the real website?"
a = "Find the first single slash after https://, then read the last two words before that slash (the root domain). In https://paypal.com.account-verify.net/login, the real owner is account-verify.net—not paypal.com."

[[extra.faqs]]
q = "What is the safest thing to do when I get an urgent text or email from my bank?"
a = "Never click the link or call the phone number inside the message. Close it, open your bank's official app or type the bank's address yourself (or call the number printed on the back of your physical card), and check your alerts there."

[[extra.faqs]]
q = "How can developers verify whether a suspicious email actually came from the claimed domain?"
a = "Open 'Show original' / 'View source' in your mail client and check the Authentication-Results header for spf=pass, dkim=pass, and dmarc=pass aligned with the sender's root domain—and check domain registration age with whois."
+++

Scam emails used to be easy to spot—broken grammar, blurry logos, and awkward formatting. Today, phishing kits use LLMs to write spotless English, clone your bank's or GitHub's exact HTML layout, and serve the fake login page over valid `https://` with a freshly minted TLS certificate.

You cannot rely on *"does this look professional?"* anymore. Instead, rely on **four mechanical checks** that attackers cannot fake—plus the quick header and CLI verification steps developers use to prove whether a suspicious email or login domain is fraudulent in seconds.

## Check 1: Read every web address from right to left

This is the single highest-value URL skill most people were never taught.

In any link, everything **before** the first single `/` after `https://` is the hostname, and the **real owner** is always the **rightmost root domain** right before that slash:

```text
https://  paypal.com . account-verify.net  /login
          ▲            ▲                     ▲
     fake prefix   THE REAL OWNER         page path
    (attacker can  (scammer's domain)
     write anything)
```

Compare these four URLs:

| Link | True root domain owner | Legit or phishing? |
|---|---|---|
| `https://secure.chase.com/alerts` | `chase.com` | **Real** (`secure` is a subdomain owned by `chase.com`) |
| `https://chase.com.alert-center.co/login` | `alert-center.co` | **Fake** (`chase.com` is just an arbitrary subdomain prefix) |
| `https://chase-security-alerts.com/login` | `chase-security-alerts.com` | **Fake** (hyphenated lookalike domain) |
| `https://xn--pple-43d.com/signin` | `xn--pple-43d.com` | **Fake** (Punycode homograph using Cyrillic `а` to imitate `apple.com`) |

- **On a laptop:** hover over the button or link without clicking and inspect the true destination in the bottom-left browser bar.
- **On a phone:** press and hold the link to preview the full URL before opening it.
- **Watch for `user@host` tricks:** In `https://github.com@evil-login.net/session`, everything before `@` is ignored HTTP userinfo—the browser actually navigates to **`evil-login.net`**!

## Check 2: Ignore the HTTPS padlock as a trust badge

Many people still assume *"if it starts with `https://` and shows a padlock, it's safe."* That stopped being true the day automated free TLS certificates became universal.

As explained in [how websites actually work](@/posts/how-websites-work-domains-dns-hosting-https.md), HTTPS only guarantees an **encrypted pipe** between your browser and whatever domain sits in the address bar. An attacker registers `github-token-verify.net` at 2:00 PM, gets a free Let's Encrypt HTTPS certificate at 2:01 PM, and sends emails at 2:02 PM. A padlock on a fake domain just means you are sending your password privately to a scammer.

## Check 3: Spot the emotional trigger + use the "Side Door" rule

Almost every phishing attack tries to rush you past your normal judgment using one of four scripts:
- **Fear / account suspension:** *"Your GitHub/bank/AWS account will be suspended in 2 hours unless you verify."*
- **Authority:** *"Hi, I'm stepping into a board meeting—approve this wire or buy gift cards urgently."*
- **Routine distraction:** *"Your package couldn't be delivered—pay a $1.99 redelivery fee."*
- **Unexpected reward:** *"Unclaimed tax refund / payroll adjustment—sign in to view."*

Whenever a message creates urgency, apply the **Side Door rule**:
1. **Do not click the link, scan the QR code, or call the phone number inside the message.**
2. Close the email or text completely.
3. Open your official app, bookmark, or manually typed domain—or flip over your physical bank card to call the real support number.

If the alert is genuine, it will be waiting inside your real account dashboard.

## Check 4: Inspect real email headers & domain age (30-second technical check)

Anyone can set an email's display name to `Apple Security` or `GitHub Billing` while the real sender address is `alerts@random-mailer.xyz`. For technical verification, click **Show original** (Gmail) or **View message source** and inspect `Authentication-Results`:

```text
Authentication-Results: mx.google.com;
       dkim=fail header.i=@paypal.com;
       spf=softfail (domain of transitioning billing@paypal.com does not designate 198.51.100.44 as permitted sender);
       dmarc=fail (p=REJECT) header.from=paypal.com
```

Look for **alignment**: `spf=pass`, `dkim=pass`, and `dmarc=pass` matching the exact root domain shown in `From:` (read [email deliverability: SPF, DKIM, and DMARC explained](@/posts/email-deliverability-spf-dkim-dmarc-explained.md) for how each record works).

You can also inspect a suspicious domain from your terminal *without ever opening it in a browser*:

```bash
# 1. Check domain registration date (phishing domains are frequently < 7 days old!)
whois suspicious-login-verify.net | grep -iE 'Creation Date|Registrar:'

# 2. Inspect DNS records cleanly without fetching the web page
dig +short A suspicious-login-verify.net
dig +short TXT suspicious-login-verify.net
```

## Modern phishing twists & why passkeys shut down 99% of them

- **QR codes ("quishing"):** A QR code on a parking meter, PDF invoice, or login prompt hides the URL from your eyes. Always inspect the decoded URL preview before tapping open.
- **Reverse-proxy AiTM (Adversary-in-the-Middle) kits:** Modern phishing sites proxy your real bank or GitHub login live—stealing both your password **and** your 6-digit SMS/TOTP 2FA code!
- **Why passkeys & password managers win:** A password manager refuses to autofill your `github.com` password on `github-verify.net`. Even better, **WebAuthn / passkeys** cryptographically bind the login challenge to the exact origin domain—so even a real-time reverse-proxy phishing site **cannot replay your passkey** ([passwords, 2FA, and passkeys explained](@/posts/passwords-2fa-and-passkeys-explained.md)).

## Quick 30-second verification checklist (save or share)

| Question | Safe signal | Phishing red flag |
|---|---|---|
| **Root domain (read right-to-left before first `/`)** | Exact official domain (`github.com`, `chase.com`) | Lookalike hyphen, random TLD (`.xyz`, `.co`), `user@host`, or `xn--` Punycode |
| **Sender address & headers** | Real domain + `spf=pass`, `dkim=pass`, `dmarc=pass` | Display-name spoof, misaligned domain, or failed DMARC |
| **Emotional framing** | Calm notice with normal next steps | Countdown clock, threat of immediate lock, gift-card or wire urgency |
| **Password manager / passkey behavior** | Autofills automatically on exact origin | Refuses to autofill or passkey prompt does not match |

## What to do if you already clicked or typed a password

1. **Clicked the link, typed nothing, downloaded nothing:** Close the tab immediately—modern updated browsers rarely get compromised from a single page view alone.
2. **Typed your password on a fake page:** Change that password immediately (via the real site's side door), click **"Sign out of all active sessions"** / revoke active tokens, change the same password anywhere else you reused it, and enable a passkey or authenticator app.
3. **Entered a card number:** Freeze or cancel the card immediately inside your bank's official app.

## Frequently asked questions

**If a website starts with `https://` and shows a padlock, is it safe?**
No. HTTPS only means your connection to that server is encrypted so strangers on Wi-Fi cannot eavesdrop. Anyone—including a scammer—can get a free HTTPS certificate for a fake domain in two minutes. Always verify the actual root domain name.

**How can I tell which part of a long URL is the real website?**
Find the first single slash after `https://`, then read the last two words before that slash (the root domain). In `https://paypal.com.account-verify.net/login`, the real owner is `account-verify.net`—not `paypal.com`.

**What is the safest thing to do when I get an urgent text or email from my bank?**
Never click the link or call the phone number inside the message. Close it, open your bank's official app or type the bank's address yourself (or call the number printed on the back of your physical card), and check your alerts there.

**How can developers verify whether a suspicious email actually came from the claimed domain?**
Open "Show original" / "View source" in your mail client and check the `Authentication-Results` header for `spf=pass`, `dkim=pass`, and `dmarc=pass` aligned with the sender's root domain—and check domain registration age with `whois`.
