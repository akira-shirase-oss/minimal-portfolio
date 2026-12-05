+++
title = "Fixing Cloudflare Error 525 / 526 and Caddy 502 Bad Gateway on a VPS"
description = "Step-by-step troubleshooting for Cloudflare 525 SSL handshake failed, 526 invalid certificate, Caddy 502 Bad Gateway, Origin Pulls, and Cf-Connecting-Ip."
date = 2026-12-05T12:45:00-05:00

[taxonomies]
tags = ["architecture", "security", "reliability", "web"]

[extra]
kind = "guide"
seo_title = "Fix Cloudflare 525 / 526 & Caddy 502 Bad Gateway on VPS"
related = ["caddy-vs-nginx-reverse-proxy", "hyper-header-read-timeout-kills-idle-keep-alive", "self-hosting-web-apps-vps-caddy-systemd-neon-cloudflare"]

[[extra.faqs]]
q = "What causes Cloudflare Error 525 (SSL Handshake Failed) with Caddy?"
a = "Error 525 means Cloudflare connected to your VPS on port 443, but the TLS handshake failed. Common causes: Caddy has not yet obtained a certificate (often because Cloudflare orange-cloud broke HTTP-01 challenge or firewall blocked 443), a second-level subdomain like app.sub.example.com is not covered by Cloudflare's Universal SSL, or Caddy's tls client_auth (Authenticated Origin Pulls) rejected the cert."

[[extra.faqs]]
q = "What causes Cloudflare Error 526 (Invalid SSL Certificate)?"
a = "Error 526 happens when Cloudflare's SSL/TLS mode is set to Full (Strict), but your origin server presented a self-signed, expired, or hostname-mismatched certificate instead of a valid Let's Encrypt or Cloudflare Origin CA certificate."

[[extra.faqs]]
q = "Why does Caddy return 502 Bad Gateway even when my backend app is running?"
a = "Usually one of three causes: Caddy is proxying to the wrong port or container network, an idle keep-alive socket was closed by the backend (e.g., hyper's 30s header_read_timeout) before Caddy's upstream keepalive expired, or the backend closed active SSE streams abruptly during a restart."

[[extra.faqs]]
q = "How do you get the real client IP in Caddy behind Cloudflare safely?"
a = "Configure Caddy's trusted_proxies to Cloudflare's published IP ranges (and ideally enforce Authenticated Origin Pulls so direct internet traffic cannot reach Caddy), then read Cf-Connecting-Ip rather than blindly trusting X-Forwarded-For."
+++

Flip the orange cloud on in Cloudflare DNS in front of a fresh Caddy + VPS setup, reload your browser, and one of three cryptic errors immediately greets you: **`Error 525: SSL handshake failed`**, **`Error 526: Invalid SSL certificate`**, or **`502 Bad Gateway`**.

All three errors are fast to diagnose once you separate **Hop 1 (Cloudflare Edge → Caddy on port 443)** from **Hop 2 (Caddy → your app on `127.0.0.1:8080`)**. Here is the exact diagnostic ladder and the hardened Caddy + Cloudflare configuration we run on our own production droplet.

## Quick diagnostic table (pinpoint the broken hop in 30 seconds)

| Error | Which hop failed? | Top root causes | First command to run |
|---|---|---|---|
| **Cloudflare `525`** | Cloudflare → Caddy (TLS handshake) | Port 443 closed/no TLS listener; Caddy cert not issued yet; Authenticated Origin Pull cert mismatch; SNI mismatch | `openssl s_client -connect <VPS_IP>:443 -servername app.example.com` |
| **Cloudflare `526`** | Cloudflare → Caddy (cert trust) | Cloudflare set to **Full (Strict)** while origin uses self-signed / expired / wrong-domain cert | Check `Verify return code` + SAN hostnames in `openssl s_client` |
| **Caddy `502`** | Caddy → Backend app (`127.0.0.1`) | App crashed or wrong port; Docker network mismatch; **idle keep-alive race** (`hyper` 30s timeout vs Caddy default); deploy reload without graceful drain | `curl -i http://127.0.0.1:8080/healthz` + `journalctl -u caddy -n 50` |
| **Cloudflare `521`** | Cloudflare → VPS TCP connect | Caddy isn't running or UFW/cloud firewall is dropping ports 80/443 | `systemctl status caddy` + `ss -tulpn \| grep 443` |

## Fixing Cloudflare Error `525` & `526` cleanly

### Trap 1: Cloudflare SSL mode set to `Flexible` or mismatched with Caddy
Never use Cloudflare **Flexible** mode (it connects to your origin over plain HTTP port 80, creating infinite HTTPS redirect loops when Caddy redirects HTTP → HTTPS!). Always use **`Full (Strict)`**.

### Trap 2: Two-level subdomains breaking Cloudflare Universal SSL
Cloudflare's free Universal SSL certificate only covers `example.com` and `*.example.com` (one level deep). A hostname like `app.product.example.com` fails TLS at the edge unless you pay for Advanced Certificate Manager. Use one-level hostnames like **`productapp.example.com`** (the rule we follow across `colophonapp.404human.dev`).

### Trap 3: Authenticated Origin Pulls (mTLS) — use *your* zone cert
Enabling **Authenticated Origin Pulls** guarantees nobody can bypass Cloudflare and hit your VPS IP directly. When configuring Caddy's `client_auth`, use **your own Cloudflare zone-level Origin Pull client certificate**, not Cloudflare's shared global cert (otherwise any other Cloudflare customer could theoretically proxy to your origin IP!).

### Copy-ready hardened `Caddyfile` (Cloudflare Origin CA + Origin Pulls + safe keep-alive)

```text
{
    # Turn off Caddy's localhost:2019 admin API in production unless required
    admin off
    servers {
        # Only trust Cloudflare's edge IPs for forwarding headers
        trusted_proxies static 173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22
        client_ip_headers Cf-Connecting-Ip
    }
}

app.example.com {
    # Origin certificate issued in Cloudflare Dashboard -> SSL/TLS -> Origin Server
    tls /etc/caddy/certs/origin.pem /etc/caddy/certs/origin.key {
        client_auth {
            mode require_and_verify
            trusted_ca_cert_file /etc/caddy/certs/zone-origin-pull-ca.pem
        }
    }

    reverse_proxy 127.0.0.1:8080 {
        transport http {
            # CRITICAL: keep below your backend's idle/header timeout (e.g. hyper 30s)!
            keepalive 20s
            dial_timeout 5s
            response_header_timeout 30s
        }
    }
}
```

## Fixing intermittent Caddy `502 Bad Gateway` errors

If `/healthz` works 99% of the time and randomly throws `502 Bad Gateway` once every few minutes:

1. **Idle keep-alive timeout mismatch:** Caddy pools HTTP/1.1 keep-alive connections to `127.0.0.1:8080` for 2 minutes by default. If your Rust (`hyper`) or Go backend closes idle connections after 30 seconds, Caddy occasionally writes a new request into a socket your backend just closed—instant `502`! Setting `keepalive 20s` (below the backend timeout) eliminates the race completely ([full root-cause post-mortem](@/posts/hyper-header-read-timeout-kills-idle-keep-alive.md)).
2. **Deploy restarts killing open SSE streams:** If your backend has open Server-Sent Events connections and restarts without cancelling SSE tokens cleanly, `systemd` hits its stop timeout and `SIGKILL`s in-flight requests—producing a burst of `502`s on every deploy ([how we cut deploy 502s to 0/411 probes](@/posts/axum-graceful-shutdown-sse-502.md)).
3. **Real client IP & rate limiting:** Never rate-limit by `RemoteAddr` behind Caddy, or every user looks like `127.0.0.1` and one noisy caller locks out your whole app (see [rate limiting behind Caddy](@/posts/rate-limiting-behind-caddy-127-0-0-1-and-ipv6-spray.md) and [Caddy vs Nginx](@/posts/caddy-vs-nginx-reverse-proxy.md)).

## Verify both hops from your VPS terminal

```bash
# 1. Test backend directly on loopback (bypasses Caddy & Cloudflare)
curl -fsS -i http://127.0.0.1:8080/healthz

# 2. Test Caddy TLS cert & SNI directly on localhost:443
openssl s_client -connect 127.0.0.1:443 -servername app.example.com </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -dates -ext subjectAltName

# 3. Inspect Caddy's exact upstream error reason
journalctl -u caddy --since "10 minutes ago" --no-pager
```

## Frequently asked questions

**What causes Cloudflare Error `525` (SSL Handshake Failed) with Caddy?**
Error `525` means Cloudflare connected to your VPS on port 443, but the TLS handshake failed. Common causes: Caddy has not yet obtained a certificate (often because Cloudflare orange-cloud broke HTTP-01 challenge or firewall blocked 443), a second-level subdomain like `app.sub.example.com` is not covered by Cloudflare's Universal SSL, or Caddy's `tls client_auth` (Authenticated Origin Pulls) rejected the cert.

**What causes Cloudflare Error `526` (Invalid SSL Certificate)?**
Error `526` happens when Cloudflare's SSL/TLS mode is set to `Full (Strict)`, but your origin server presented a self-signed, expired, or hostname-mismatched certificate instead of a valid Let's Encrypt or Cloudflare Origin CA certificate.

**Why does Caddy return `502 Bad Gateway` even when my backend app is running?**
Usually one of three causes: Caddy is proxying to the wrong port or container network, an idle keep-alive socket was closed by the backend (e.g., `hyper`'s 30s `header_read_timeout`) before Caddy's upstream `keepalive` expired, or the backend closed active SSE streams abruptly during a restart.

**How do you get the real client IP in Caddy behind Cloudflare safely?**
Configure Caddy's `trusted_proxies` to Cloudflare's published IP ranges (and ideally enforce Authenticated Origin Pulls so direct internet traffic cannot reach Caddy), then read `Cf-Connecting-Ip` rather than blindly trusting `X-Forwarded-For`.
