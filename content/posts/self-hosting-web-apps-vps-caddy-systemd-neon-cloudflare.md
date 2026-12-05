+++
title = "Self-hosting web apps on one VPS: Caddy, systemd, Neon, and Cloudflare"
description = "Complete blueprint for hosting multiple Rust/web apps on one VPS: shared Caddyfile imports, zone-level Origin Pulls, systemd isolation, Neon, and audits."
date = 2026-11-23T11:45:00-05:00
updated = 2026-12-05

[taxonomies]
tags = ["architecture", "security", "reliability", "postgres"]

[extra]
seo_title = "Self-Hosting Web Apps on One VPS: Caddy, systemd & Neon"
kind = "guide"
related = ["bulletproof-systemd-unit-files-for-web-services", "fixing-cloudflare-error-525-526-and-caddy-502-bad-gateway", "linux-server-hardening-and-zero-downtime-vps-deploys"]

[[extra.faqs]]
q = "Can you safely host multiple web apps on a single 2 GB VPS?"
a = "Yes—especially with compiled Rust or Go binaries. Give each app its own Linux user, root-only env file, distinct loopback port, modular /etc/caddy/sites/<app>.caddy snippet, and memory-capped systemd unit so no single app can overwrite another app's config or starve the host."

[[extra.faqs]]
q = "Why use Cloudflare Authenticated Origin Pulls with a zone-level certificate?"
a = "If someone discovers your VPS IPv4 address, they can bypass Cloudflare's WAF and spoof Cf-Connecting-Ip directly against Caddy. Requiring mTLS Authenticated Origin Pulls with your own zone-level client certificate (not Cloudflare's shared global cert) guarantees only your Cloudflare zone can reach port 443."

[[extra.faqs]]
q = "Why avoid two-level subdomains like app.product.example.com on Cloudflare?"
a = "Cloudflare's free Universal SSL certificate covers only example.com and *.example.com (one level deep). Naming apps productapp.example.com instead of app.product.example.com works cleanly on free Universal SSL with zero paid Advanced Certificate Manager add-ons."

[[extra.faqs]]
q = "How should secrets reach a self-hosted VPS safely?"
a = "Write secrets to root-only chmod 600 environment files loaded by systemd's EnvironmentFile=, never pass secrets in CLI flags or docker run arguments (where ps aux leaks them), keep .prev backups for rollback, and separate credentials by purpose (media vs backups)."
+++

Running your own small Linux VPS with **Caddy + `systemd` + managed Postgres (Neon) + Cloudflare** gives you flat monthly pricing, always-on background loops, sub-50 ms deploys, and zero Kubernetes complexity. It also gives you six subtle ways to break TLS, leak client IP spoofing, or overwrite a sibling app's config on deploy day if you improvise.

Here is the exact **multi-app single-VPS architecture** we run for [Colophon CMS](@/colophon/_index.md), [Service Monitor](@/service-monitor/_index.md), and [Durable Runner](@/durable-runner/_index.md) on one shared DigitalOcean droplet—including the port registry, modular Caddy config, secret helper rules, and pre-go-live verification checks.

## The topology in one diagram

```text
Internet ──► Cloudflare Edge (DNS, Universal SSL, WAF, Public Read Cache)
                │
                ├── Static landing & docs ──► Cloudflare Pages (Astro / Zola)
                │
                └── Dynamic apps (mTLS Zone Origin Pulls on :443)
                       │
                       ▼
              Shared DigitalOcean VPS (UFW: 22, 80, 443 only)
                └── Caddy (admin off, Cf-Connecting-Ip, imports sites/*.caddy)
                      ├── colophonapp.example.com ──► 127.0.0.1:8101 (systemd: colophon)
                      ├── runnerapp.example.com   ──► 127.0.0.1:8102 (systemd: runner)
                      └── monitorapp.example.com  ──► 127.0.0.1:8103 (systemd: monitor)
                                                           │
                                            Neon Postgres (sslmode=verify-full)
                                            + Off-box encrypted backups
```

Notice the clean split:
- **Static marketing pages, portfolios, and docs** stay on **Cloudflare Pages** (zero origin load, free bandwidth).
- **Each Rust backend serves both its `/api/*` and its SvelteKit dashboard on one origin** behind Caddy—meaning zero [CORS errors](@/posts/cors-error-explained-and-how-to-fix-it.md), simple `HttpOnly; SameSite=Lax` cookies, and one deployable binary per product ([SvelteKit + Rust architecture](@/posts/sveltekit-production-architecture-with-rust-api.md)).

## The six operational rules that prevent deploy-day disasters

### 1. Keep hostnames one level under your DNS zone
Cloudflare's free Universal SSL certificate covers `example.com` and `*.example.com` only. A two-level subdomain like `app.colophon.example.com` fails TLS handshakes immediately unless you pay for Advanced Certificate Manager. Use **`colophonapp.example.com`** (one level deep) and never hit that wall.

### 2. Modular Caddy imports + a committed loopback port registry
When multiple services coexist on one VPS, **no product installer is allowed to overwrite `/etc/caddy/Caddyfile`, `/etc/ssh/sshd_config`, or global UFW rules.** Assign every product a dedicated loopback port in a small checked-in registry (`8101`, `8102`, `8103`, ...), bind every app strictly to `127.0.0.1:<port>`, and give Caddy one root file that imports per-app files:

```text
# /etc/caddy/Caddyfile (shared root — never overwritten by individual app deploys)
{
    admin off
    servers {
        trusted_proxies static 173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22
        client_ip_headers Cf-Connecting-Ip
    }
}

import /etc/caddy/sites/*.caddy
```

```text
# /etc/caddy/sites/colophon.caddy (owned solely by colophon's idempotent installer)
colophonapp.example.com {
    tls /etc/caddy/certs/origin.pem /etc/caddy/certs/origin.key {
        client_auth {
            mode require_and_verify
            trusted_ca_cert_file /etc/caddy/certs/zone-origin-pull-ca.pem
        }
    }

    reverse_proxy 127.0.0.1:8101 {
        flush_interval -1
        transport http {
            # Must stay strictly below Rust hyper's 30s idle/header timeout!
            keepalive 20s
            dial_timeout 5s
        }
    }
}
```

### 3. Lock down the origin with zone-level Authenticated Origin Pulls
If an attacker scans IPv4 space and finds your droplet IP, they can bypass Cloudflare's WAF and send forged `Cf-Connecting-Ip` headers straight to Caddy. Enforcing **`client_auth { mode require_and_verify }`** with **your own zone-level Cloudflare Origin Pull CA** (never Cloudflare's shared global cert!) rejects every non-Cloudflare connection during the TLS handshake itself. (See our full [Cloudflare 525/526 & Caddy 502 troubleshooting guide](@/posts/fixing-cloudflare-error-525-526-and-caddy-502-bad-gateway.md).)

### 4. Isolate every service in its own hardened `systemd` unit
Give each app its own unprivileged OS user (`User=colophon`), memory ceiling (`MemoryMax=768M` so one noisy app cannot OOM-kill neighbors), `ProtectSystem=strict`, and root-owned `chmod 600` `EnvironmentFile=/etc/colophon/env` (copy our full hardened template from [bulletproof `systemd` unit files](@/posts/bulletproof-systemd-unit-files-for-web-services.md)).

### 5. Move secrets safely without shell history, chat logs, or `argv`
Never pass `DATABASE_URL` or API tokens as CLI arguments (`ps aux` exposes them). Use a tiny root-only helper on the VPS (`/root/put-secret`) that reads from stdin, validates permissions (`0600 root:root`), keeps a `.prev` backup for instant rollback, and refuses accidental overwrites unless `--replace` is passed:

```bash
#!/usr/bin/env bash
set -euo pipefail
# Usage (reads secret cleanly from stdin — never in shell history or ps aux):
#   printf '%s\n' "DATABASE_URL=postgres://..." | sudo /root/put-secret /etc/colophon/env --replace
TARGET="${1:?target path required}"
REPLACE="${2:-}"

if [ -e "$TARGET" ] && [ "$REPLACE" != "--replace" ]; then
  echo "Refusing to overwrite $TARGET without --replace" >&2
  exit 2
fi

mkdir -p "$(dirname "$TARGET")"
umask 077
[ -e "$TARGET" ] && cp -p "$TARGET" "${TARGET}.prev"
cat > "${TARGET}.tmp"
chown root:root "${TARGET}.tmp"
chmod 600 "${TARGET}.tmp"
mv -f "${TARGET}.tmp" "$TARGET"
```

Always keep separate credentials per purpose: your app's media-upload key must never double as your database-backup bucket key.

### 6. Prove Neon migrations & idempotent installers *before* deploy day
- **Non-superuser Neon probe:** Stock local Postgres CI runs as superuser, hiding statements Neon refuses (`ALTER ... SET` custom settings, SCRAM verifiers, `ALTER OWNER TO`). Run migrations against a scratch Neon database before scheduling deploy day ([Neon non-superuser migration guide](@/posts/neon-postgres-migrations-without-superuser.md)) and enforce `sslmode=verify-full`.
- **Test every installer twice:** Every host setup script must fail closed (`set -euo pipefail`, no `yes | cmd` hiding errors) and succeed cleanly on a second run without clobbering sibling apps.

## Why we keep backups, monitoring, and app state in separate failure domains

A single VPS is remarkably reliable when every dependency outside the box stays cleanly separated:
- **Database on Neon Postgres:** if the droplet disk dies completely, spinning up a fresh VPS takes 10 minutes with zero lost database state.
- **Encrypted backups to object storage:** run a scheduled [systemd backup timer](@/posts/bulletproof-systemd-unit-files-for-web-services.md) with a separate write-only bucket credential, and rehearse a full restore onto a scratch database periodically.
- **External monitoring from a different region:** [Service Monitor](@/service-monitor/_index.md) runs on a separate host so an outage on the main droplet triggers an immediate alert instead of dying silently beside the apps it watches.

## Five-minute post-deploy verification checklist

Run these exact checks from an external machine and inside the VPS before opening traffic:

```bash
# 1. Direct HTTPS to VPS IP without Cloudflare client cert MUST fail TLS handshake
openssl s_client -connect <VPS_IP>:443 -servername colophonapp.example.com </dev/null

# 2. Verify Caddy admin API (:2019) is closed and apps listen ONLY on 127.0.0.1
sudo ss -tulpn | grep -E ':(2019|8101|8102|8103)'

# 3. Audit systemd sandboxing scores across every hosted service
sudo systemd-analyze security colophon.service

# 4. Confirm live public health & HSTS headers through Cloudflare
curl -sI https://colophonapp.example.com/healthz | grep -iE '^(http/|strict-transport|x-frame)'
```

*(Also pair this host layout with SSH key-only lockdown, UFW, and unattended security upgrades—covered in [Linux server hardening & zero-downtime VPS deploys](@/posts/linux-server-hardening-and-zero-downtime-vps-deploys.md).)*

## Frequently asked questions

**Can you safely host multiple web apps on a single 2 GB VPS?**
Yes—especially with compiled Rust or Go binaries. Give each app its own Linux user, root-only env file, distinct loopback port, modular `/etc/caddy/sites/<app>.caddy` snippet, and memory-capped `systemd` unit so no single app can overwrite another app's config or starve the host.

**Why use Cloudflare Authenticated Origin Pulls with a zone-level certificate?**
If someone discovers your VPS IPv4 address, they can bypass Cloudflare's WAF and spoof `Cf-Connecting-Ip` directly against Caddy. Requiring mTLS Authenticated Origin Pulls with your own zone-level client certificate (not Cloudflare's shared global cert) guarantees only your Cloudflare zone can reach port 443.

**Why avoid two-level subdomains like `app.product.example.com` on Cloudflare?**
Cloudflare's free Universal SSL certificate covers only `example.com` and `*.example.com` (one level deep). Naming apps `productapp.example.com` instead of `app.product.example.com` works cleanly on free Universal SSL with zero paid Advanced Certificate Manager add-ons.

**How should secrets reach a self-hosted VPS safely?**
Write secrets to root-only `chmod 600` environment files loaded by `systemd`'s `EnvironmentFile=`, never pass secrets in CLI flags or `docker run` arguments (where `ps aux` leaks them), keep `.prev` backups for rollback, and separate credentials by purpose (media vs. backups).
