+++
title = "JWT explained: decoding tokens locally, verification, and cookies vs localStorage"
description = "How to decode a JWT safely offline (without pasting secrets online), verify signatures properly, avoid alg:none traps, and choose cookies vs JWTs."
date = 2026-12-05T11:00:00-05:00

[taxonomies]
tags = ["security", "architecture", "web", "reliability"]

[extra]
noindex = true
kind = "guide"
seo_title = "JWT Decoder & Security Guide: Cookies vs localStorage"
related = ["oauth-pkce-explained-with-code", "async-cache-await-resurrects-revoked-tokens", "api-security-checklist-with-tests"]

[[extra.faqs]]
q = "Is it safe to paste a production JWT into an online JWT decoder?"
a = "No. A JWT payload is only Base64URL-encoded (not encrypted), and pasting a live access or ID token into a third-party website exposes your active bearer credential and user claims. Always decode production tokens locally in your terminal using jq, Node.js, or Python."

[[extra.faqs]]
q = "Are JWT payloads encrypted?"
a = "No. Standard JWS tokens (the three dot-separated segments starting with eyJ...) are signed for integrity, not encrypted. Anyone who intercepts the token can Base64URL-decode the header and payload immediately—never put passwords, secrets, or sensitive PII inside JWT claims."

[[extra.faqs]]
q = "Should I store JWTs in localStorage or HttpOnly cookies?"
a = "Store browser session credentials in HttpOnly, Secure, SameSite=Lax cookies whenever possible. Storing JWTs in localStorage exposes them to any Cross-Site Scripting (XSS) bug or compromised third-party script on the page."

[[extra.faqs]]
q = "How do you revoke a stateless JWT after a user logs out or a key leaks?"
a = "A purely stateless JWT cannot be revoked until its exp timestamp expires. To support immediate logout or revocation, keep access tokens very short-lived (5-15 minutes) with revocable server-side refresh tokens, or store session/token IDs in a database or cache with generation-checked invalidation."
+++

Every week, developers paste live production bearer tokens into random browser-based "JWT decoder" websites just to inspect an `exp` timestamp or `sub` claim.

Pause before doing that: **a JWT is not encrypted—it is signed Base64URL JSON.** Pasting an active production token into an external site hands over a live credential (plus user IDs, scopes, and tenant metadata). You can decode any JWT in one second offline in your terminal, and understanding what is actually inside those three segments saves you from the worst authentication bugs in web apps.

Here is how to decode JWTs safely offline, the five verification bugs that break real APIs, and why our hosted apps ([Colophon CMS](@/colophon/_index.md) and [Service Monitor](@/service-monitor/_index.md)) use **same-origin `HttpOnly` session cookies** for browsers and **scoped, revocable bearer tokens** for APIs instead of stuffing JWTs into `localStorage`.

## Decode any JWT safely offline (zero websites, zero leaks)

A JWT has three dot-separated Base64URL parts: `header.payload.signature`. Notice that Base64URL uses `-` and `_` instead of `+` and `/`, and omits `=` padding.

### One-line CLI decoders (pick your tool)

```bash
# Node.js (handles Base64URL natively in Node 16+)
node -e 'const [h,p] = process.argv[1].split("."); console.log(JSON.parse(Buffer.from(h,"base64url")), JSON.parse(Buffer.from(p,"base64url")))' "$TOKEN"
```

```bash
# Python 3 (zero external libraries)
python3 -c 'import sys,base64,json; dec=lambda s: json.loads(base64.urlsafe_b64decode(s+"==")); h,p,_=sys.argv[1].split("."); print(json.dumps({"header":dec(h),"payload":dec(p)}, indent=2))' "$TOKEN"
```

```bash
# jq + base64 (macOS / Linux)
echo "$TOKEN" | cut -d. -f2 | tr '_-' '/+' | awk '{l=length($0)%4; if(l==2) $0=$0"=="; else if(l==3) $0=$0"="; print}' | base64 -d | jq .
```

**Important distinction:** Decoding reads the JSON inside the token—it does **not** prove the signature is valid! Never make an authorization decision from a decoded JWT without verifying its cryptographic signature first.

## Anatomy of a JWT (and what each claim checks)

```json
// Header (Segment 1)
{
  "alg": "EdDSA",
  "typ": "JWT",
  "kid": "key-2026-12"
}

// Payload (Segment 2)
{
  "iss": "https://auth.example.com",
  "sub": "usr_01J9XK2M8P",
  "aud": "https://api.example.com",
  "exp": 1764951600,
  "iat": 1764950700,
  "jti": "tok_9f4c2b8e",
  "scope": "content:draft"
}
```

When your server verifies an incoming JWT, **signature verification alone is not enough**. Check all five fields explicitly:

1. **`alg` pinned server-side:** Never trust the token's own `alg` header to decide how to verify it. Reject `alg: "none"` and pin your expected algorithm (`EdDSA` or `RS256` / `ES256`) in server configuration.
2. **`exp` (expiration):** Reject expired tokens (allow at most 30–60 seconds of clock skew).
3. **`iss` (issuer):** Must exactly match your identity provider URL.
4. **`aud` (audience):** Must match *this* specific API—otherwise a token minted for Service A can be replayed against Service B.
5. **`kid` (key ID):** Look up `kid` in an explicit map of public keys (never interpolate `kid` into a file path or SQL query!).

## Five JWT security traps that cause real incidents

| Trap | What goes wrong | Concrete fix |
|---|---|---|
| **1. `jwt.decode()` instead of `jwt.verify()`** | Code parses claims without checking the signature—anyone can forge `"role": "admin"` | Always call `verify` with an explicit algorithm allowlist and key |
| **2. Algorithm confusion (`RS256` → `HS256`)** | Server allows both RSA and HMAC; attacker signs with the server's *public* RSA key as an HMAC secret | Pin one asymmetric algorithm (`EdDSA` / `ES256` / `RS256`) in verifier options |
| **3. Storing JWTs in `localStorage`** | Any XSS vulnerability or compromised npm dependency reads `localStorage.getItem("token")` silently | Use `HttpOnly; Secure; SameSite=Lax` cookies for browser apps |
| **4. Long-lived tokens with no revocation path** | A stolen 30-day JWT stays valid even after password reset or account deletion | Keep stateless JWTs short (5–15 min) or back sessions with a server-side store |
| **5. Stale auth cache resurrecting revoked tokens** | An async cache lookup across `.await` writes a revoked token back into memory after eviction | Guard cache fills with a monotonic invalidation generation counter ([exact race & fix](@/posts/async-cache-await-resurrects-revoked-tokens.md)) |

## Cookies vs. JWTs: how we actually build auth

Developers often default to JWTs for browser dashboards because tutorials make them sound "modern and stateless." In practice, once you add immediate logout, role changes, and account suspension, you end up needing server-side state anyway.

| Use case | Best auth mechanism | Why |
|---|---|---|
| **Same-origin web app / dashboard** (SvelteKit + Rust API on one domain) | **Opaque `HttpOnly; Secure; SameSite=Lax` session cookie** | Immune to JS/XSS token theft, instant logout/revocation, zero [CORS](@/posts/cors-error-explained-and-how-to-fix-it.md) headaches |
| **CLI, CI, or server-to-server API** | **Scoped opaque API token** (hashed with SHA-256 in Postgres, prefix-indexed) | Easy to scope per workspace/role, rotate, audit, and revoke immediately |
| **Cross-domain / federated OAuth 2.1 (e.g., remote MCP)** | **Short-lived signed JWT access token + revocable refresh token** | Lets resource servers validate tokens cleanly with OAuth PKCE ([PKCE guide](@/posts/oauth-pkce-explained-with-code.md)) |

In both [Colophon CMS](@/colophon/_index.md) and [Service Monitor](@/service-monitor/_index.md), browser sessions use opaque `HttpOnly` cookies on the same origin, while automation and MCP clients use explicitly scoped bearer tokens—tested by automated [API security tests](@/posts/api-security-checklist-with-tests.md) that verify revoked tokens fail immediately.

## Frequently asked questions

**Is it safe to paste a production JWT into an online JWT decoder?**
No. A JWT payload is only Base64URL-encoded (not encrypted), and pasting a live access or ID token into a third-party website exposes your active bearer credential and user claims. Always decode production tokens locally in your terminal using `jq`, Node.js, or Python.

**Are JWT payloads encrypted?**
No. Standard JWS tokens (the three dot-separated segments starting with `eyJ...`) are signed for integrity, not encrypted. Anyone who intercepts the token can Base64URL-decode the header and payload immediately—never put passwords, secrets, or sensitive PII inside JWT claims.

**Should I store JWTs in `localStorage` or `HttpOnly` cookies?**
Store browser session credentials in `HttpOnly`, `Secure`, `SameSite=Lax` cookies whenever possible. Storing JWTs in `localStorage` exposes them to any Cross-Site Scripting (XSS) bug or compromised third-party script on the page.

**How do you revoke a stateless JWT after a user logs out or a key leaks?**
A purely stateless JWT cannot be revoked until its `exp` timestamp expires. To support immediate logout or revocation, keep access tokens very short-lived (5–15 minutes) with revocable server-side refresh tokens, or store session/token IDs in a database or cache with generation-checked invalidation.
