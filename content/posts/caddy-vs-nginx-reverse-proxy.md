+++
title = "Caddy vs Nginx for reverse proxying modern web apps"
description = "Caddy vs Nginx in production: automatic TLS, side-by-side configs, upstream keep-alive timeouts, SSE/WebSockets, mTLS origin pulls, and when Nginx wins."
date = 2026-11-23T13:00:00-05:00
updated = 2026-12-07

[taxonomies]
tags = ["architecture", "reliability", "security"]

[extra]
seo_title = "Caddy vs Nginx (2026): Configs, Performance & When to Pick"
kind = "guide"
related = ["fixing-cloudflare-error-525-526-and-caddy-502-bad-gateway", "linux-server-hardening-and-zero-downtime-vps-deploys", "rate-limiting-behind-caddy-127-0-0-1-and-ipv6-spray"]

[[extra.faqs]]
q = "Is Caddy fast enough for production compared to Nginx?"
a = "Yes for the vast majority of web apps and APIs. While Nginx (written in C) holds the absolute ceiling for raw edge throughput and minimal RAM per connection on massive CDN fleets, Caddy (written in Go) easily handles thousands of requests per second while eliminating manual TLS renewal and boilerplate proxy errors."

[[extra.faqs]]
q = "Why choose Caddy over Nginx for a single VPS?"
a = "Caddy provisions and renews HTTPS certificates automatically with zero certbot timers, turns 60-line nginx.conf blocks into 10-line Caddyfile blocks, handles WebSockets and SSE streaming cleanly by default, and ships with modern TLS defaults out of the box."

[[extra.faqs]]
q = "What security settings should I check when running Caddy in production?"
a = "Disable Caddy's local admin API (admin off) if you do not use dynamic API reloads, align upstream keepalive below your backend's idle timeout, and enforce trusted proxy CIDRs or Cloudflare Authenticated Origin Pulls so clients cannot spoof X-Forwarded-For or Cf-Connecting-Ip."
+++

**Choose Caddy by default for self-hosted web apps, SaaS backends, and multi-service VPS setups.** Automatic HTTPS, short auditable configs, zero-boilerplate WebSocket/SSE proxying, and safe defaults eliminate 90% of reverse-proxy footguns. **Choose Nginx when you need maximum raw edge throughput on massive static/media fleets, rely on C/Lua modules (like OpenResty or ModSecurity), or operate inside an enterprise fleet already standardized on hardened Nginx templates.**

We run **Caddy** in front of every Rust service on our shared production droplet ([Colophon CMS](@/colophon/_index.md), [Service Monitor](@/service-monitor/_index.md), [Durable Runner](@/durable-runner/_index.md) — see our [self-hosting VPS layout](@/posts/self-hosting-web-apps-vps-caddy-systemd-neon-cloudflare.md)). Below is the exact side-by-side comparison—including real production `Caddyfile` vs. `nginx.conf` equivalents and the subtle proxy traps that break both.

## Caddy vs. Nginx at a glance

| Dimension | Caddy | Nginx |
|---|---|---|
| **Automatic TLS (Let's Encrypt / ZeroSSL)** | Built-in issuance, OCSP stapling & automatic renewal | External (`certbot` + systemd timer + reload hook) |
| **Config length per app** | 8–15 lines (`Caddyfile`), hard to misconfigure | 45–80 lines (`nginx.conf`), easy to drop headers on nested `location` blocks |
| **WebSockets & SSE streaming** | Works automatically (flush interval configurable) | Requires manual `proxy_http_version 1.1`, `Upgrade`/`Connection`, and `proxy_buffering off` |
| **Multi-app VPS isolation** | `import /etc/caddy/sites/*.caddy` | `include /etc/nginx/sites-enabled/*.conf` |
| **Raw throughput & RAM per conn** | Very fast (Go); slightly higher idle memory per connection | Industry ceiling (event-driven C); lowest memory overhead |
| **Zero-downtime config reload** | `caddy reload` (graceful socket handoff) | `nginx -t && nginx -s reload` (master spawns new workers) |
| **Ecosystem / custom modules** | Growing Go plugin ecosystem (`xcaddy`) | Massive decades-old ecosystem (OpenResty, njs, ModSecurity) |
| **Hidden default to audit** | Admin API enabled on `127.0.0.1:2019` (**set `admin off`** if unused) | Default `client_max_body_size 1m` and `proxy_buffering on` (breaks SSE!) |

## Side-by-side production config: reverse proxy + SSE + keep-alive + security headers

Notice how much hidden boilerplate Nginx needs just to match Caddy's safe defaults for a modern web app serving REST APIs and live SSE streams:

### Production `Caddyfile` (modular per-app snippet)

```text
# /etc/caddy/Caddyfile (shared root)
{
    admin off
    servers {
        # Only trust Cloudflare edge CIDRs; never let arbitrary callers spoof headers
        trusted_proxies static 173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22
        client_ip_headers Cf-Connecting-Ip
    }
}
import /etc/caddy/sites/*.caddy
```

```text
# /etc/caddy/sites/colophon.caddy
colophonapp.example.com {
    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
        X-Content-Type-Options "nosniff"
        X-Frame-Options "DENY"
        Referrer-Policy "strict-origin-when-cross-origin"
        -Server
    }

    reverse_proxy 127.0.0.1:8080 {
        # Flush SSE chunks immediately
        flush_interval -1
        transport http {
            # Keep strictly below Rust hyper's 30s idle/header timeout!
            keepalive 20s
            dial_timeout 5s
        }
    }
}
```

### Equivalent hardened `nginx.conf`

```nginx
upstream colophon_backend {
    server 127.0.0.1:8080;
    keepalive 32;
    keepalive_timeout 20s;
}

server {
    listen 443 ssl http2;
    server_name colophonapp.example.com;

    ssl_certificate     /etc/letsencrypt/live/colophonapp.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/colophonapp.example.com/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;

    server_tokens off;
    client_max_body_size 10m;

    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header X-Frame-Options "DENY" always;

    location /api/v1/events {
        proxy_pass http://colophon_backend;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        # CRITICAL for SSE in Nginx: disable response buffering!
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }

    location / {
        proxy_pass http://colophon_backend;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Look closely at three classic Nginx bugs people hit when hand-writing that config:
1. Forgetting `proxy_buffering off;` on SSE routes makes live dashboard events sit silently in Nginx's 4 KB memory buffer until the stream closes!
2. Using `add_header` inside a nested `location` block **silently drops all parent `server`-level `add_header` security headers** in Nginx unless you repeat them.
3. Forgetting `proxy_http_version 1.1; proxy_set_header Connection "";` disables upstream keep-alive pooling completely and opens a brand-new TCP connection per request.

## Four subtle production gotchas to verify in both

### 1. Upstream idle keep-alive alignment (stops random `502`s)
Both Caddy and Nginx pool HTTP/1.1 keep-alive connections to `127.0.0.1:8080`. If the reverse proxy keeps an idle socket alive *longer* than your backend's idle/header timeout (`hyper`'s 30 s default in Rust), the proxy will occasionally reuse a socket the backend just closed—triggering intermittent `502 Bad Gateway` errors. Always set upstream keep-alive (`keepalive 20s` in Caddy, `keepalive_timeout 20s` in Nginx) strictly below the backend's idle timeout ([exact `hyper` teardown](@/posts/hyper-header-read-timeout-kills-idle-keep-alive.md)).

### 2. Real client IP extraction & rate limiting
Behind either proxy, your app sees `127.0.0.1` as the socket peer IP. If your app naively rate-limits by socket IP, one abusive bot locks out every legitimate user on the server—and if you blindly trust `X-Forwarded-For` without `trusted_proxies` / `set_real_ip_from`, any attacker can spoof infinite fake IPs ([rate limiting behind Caddy & IPv6 spray](@/posts/rate-limiting-behind-caddy-127-0-0-1-and-ipv6-spray.md)).

### 3. Cloudflare Authenticated Origin Pulls & Error `525`/`526`
When Cloudflare sits in front of Caddy or Nginx, enforce **Authenticated Origin Pulls** using your own zone-level client CA certificate so direct scanners hitting your VPS IP get rejected at the TLS layer (see our [Cloudflare 525/526 & Caddy 502 troubleshooting guide](@/posts/fixing-cloudflare-error-525-526-and-caddy-502-bad-gateway.md)).

### 4. Validate and reload without dropping traffic
Never edit a live config and restart blindly—always validate syntax before reloading:

```bash
# Caddy validation + graceful reload
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo systemctl reload caddy

# Nginx validation + graceful reload
sudo nginx -t && sudo systemctl reload nginx

# Verify security headers & that Server banner isn't leaking versions
curl -sI https://colophonapp.example.com/healthz | grep -iE '^(http/|strict-transport|x-frame|x-content-type|server:)'
```

## When to choose which

**Choose Caddy if:**
- You are self-hosting a handful of web apps, APIs, or SaaS products on one or a few VPS nodes.
- You want automatic TLS renewal, readable 15-line site files, and safe SSE/WebSocket defaults you can audit in 30 seconds.
- You value operator reliability over squeezing the last few percent of C-level proxy memory.

**Choose Nginx if:**
- You run high-scale edge caching or serve massive static/media traffic where every megabyte of RAM per connection counts.
- You rely on OpenResty/Lua scripting, advanced cache slicing, or a specific Nginx module.
- Your team already maintains tested Nginx Ansible/Terraform modules and dashboards.

## Nginx vs. Caddy: when to migrate (and when to stay)

If you already have a working Nginx setup and are weighing **Nginx vs. Caddy**:
- **Migrate from Nginx to Caddy** if you are managing 3–30 services on a few VPS nodes, fighting `certbot` renewal hooks, or debugging subtle `proxy_buffering` / `Upgrade` regressions across long `nginx.conf` files. Most 80-line Nginx vhosts collapse into 15 lines of `Caddyfile`.
- **Stay on Nginx** if your current config is stable, version-controlled, and already integrated with OpenResty/Lua, custom caching rules, or high-density edge traffic where Nginx's lower per-connection memory footprint measurably reduces server count.

## Frequently asked questions

**Is Caddy fast enough for production compared to Nginx?**
Yes for the vast majority of web apps and APIs. While Nginx (written in C) holds the absolute ceiling for raw edge throughput and minimal RAM per connection on massive CDN fleets, Caddy (written in Go) easily handles thousands of requests per second while eliminating manual TLS renewal and boilerplate proxy errors.

**Why choose Caddy over Nginx for a single VPS?**
Caddy provisions and renews HTTPS certificates automatically with zero `certbot` timers, turns 60-line `nginx.conf` blocks into 10-line `Caddyfile` blocks, handles WebSockets and SSE streaming cleanly by default, and ships with modern TLS defaults out of the box.

**What security settings should I check when running Caddy in production?**
Disable Caddy's local admin API (`admin off`) if you do not use dynamic API reloads, align upstream `keepalive` below your backend's idle timeout, and enforce trusted proxy CIDRs or Cloudflare Authenticated Origin Pulls so clients cannot spoof `X-Forwarded-For` or `Cf-Connecting-Ip`.
