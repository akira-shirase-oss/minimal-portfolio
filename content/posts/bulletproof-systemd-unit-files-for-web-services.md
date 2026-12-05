+++
title = "Bulletproof systemd unit files for web services: restarts, sandboxing, and shutdown"
description = "Copy-ready Linux systemd service template for Rust, Go, or Node web APIs: network-online.target, restart backoff, strict sandboxing, and graceful reloads."
date = 2026-12-05T12:50:00-05:00

[taxonomies]
tags = ["security", "reliability", "architecture"]

[extra]
kind = "guide"
seo_title = "Bulletproof systemd Unit Files for Production Web Apps"
related = ["linux-server-hardening-and-zero-downtime-vps-deploys", "self-hosting-web-apps-vps-caddy-systemd-neon-cloudflare", "axum-graceful-shutdown-sse-502"]

[[extra.faqs]]
q = "Why does a systemd web service fail on reboot even though systemctl start worked?"
a = "If a unit only specifies After=network.target, systemd may start your service before network interfaces or DNS resolvers are actually configured. Use After=network-online.target and Wants=network-online.target (and configure Restart=on-failure with a RestartSec backoff) so boot races recover cleanly."

[[extra.faqs]]
q = "How do you prevent systemd from crash-looping a broken binary forever?"
a = "Set StartLimitIntervalSec=60 and StartLimitBurst=5 in the [Unit] section alongside Restart=on-failure and RestartSec=3 in [Service]. That lets transient glitches recover automatically while halting a truly broken deploy cleanly instead of pegging CPU and filling logs."

[[extra.faqs]]
q = "How should secrets be passed to a systemd service?"
a = "Store secrets in a root-only (chmod 600) environment file under /etc/<service>/env and load it via EnvironmentFile=/etc/<service>/env. Never put secrets on the ExecStart command line, where any local user can read them in ps aux."

[[extra.faqs]]
q = "How do you audit how hardened a systemd unit file actually is?"
a = "Run systemd-analyze security <service>.service on your Linux VPS. It scores every missing sandboxing directive (filesystem protection, capabilities, syscall filters) from 0.0 (most hardened) to 10.0 (wide open)."
+++

You do not need Kubernetes to run rock-solid backend services on a Linux VPS. **`systemd` is already installed on every modern Linux server**, handles automatic restarts, memory/FD caps, structured logging (`journald`), graceful `SIGTERM` draining, and kernel-level sandboxing that rivals container isolation—with zero extra daemon overhead.

Yet most blog posts ship a 9-line `.service` file running as `root` with `After=network.target` and zero limits. Here is the **copy-ready hardened `systemd` unit template** we use for our Rust services on our shared droplet ([Colophon CMS](@/colophon/_index.md), [Service Monitor](@/service-monitor/_index.md), and [Durable Runner](@/durable-runner/_index.md)), plus the exact verification commands to prove it works.

## Copy-ready production `systemd` unit (`/etc/systemd/system/myapp.service`)

```ini
[Unit]
Description=MyApp Production API Server
After=network-online.target
Wants=network-online.target
# Stop thrashing if a broken binary crashes 5 times within 60 seconds
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
User=myapp
Group=myapp
WorkingDirectory=/opt/myapp

# Load secrets from a root-owned 0600 file (NEVER pass secrets in ExecStart argv!)
EnvironmentFile=/etc/myapp/env
ExecStart=/opt/myapp/bin/myapp-server

# Clean restart & graceful shutdown bounds
Restart=on-failure
RestartSec=3
KillSignal=SIGTERM
TimeoutStopSec=30

# Resource ceilings
LimitNOFILE=65536
MemoryMax=1G
TasksMax=512

# Kernel-level sandboxing (zero extra runtime cost)
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/var/lib/myapp
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
CapabilityBoundingSet=
AmbientCapabilities=
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallFilter=~@privileged @resources

# Structured journald logs
StandardOutput=journal
StandardError=journal
SyslogIdentifier=myapp

[Install]
WantedBy=multi-user.target
```

## Five `systemd` details that prevent real outages

### 1. `After=network-online.target` + `Wants=network-online.target`
`network.target` only means the networking stack has *started*, not that your VPS has an IP address or working DNS yet! Services that immediately connect to Neon Postgres or bind an interface often crash on reboot unless you wait for `network-online.target`.

### 2. Align `TimeoutStopSec` with your app's graceful shutdown
When you run `systemctl restart myapp`, `systemd` sends `SIGTERM` and waits `TimeoutStopSec` (30s above) before escalating to `SIGKILL`. Make sure your backend cancels open SSE streams and drains in-flight HTTP requests well inside that 30-second window (see [fixing Axum graceful shutdown SSE 502s](@/posts/axum-graceful-shutdown-sse-502.md)).

### 3. Secrets in `chmod 600` `EnvironmentFile`, never in `ExecStart`
Anything placed in `ExecStart=/opt/myapp/bin/server --db-pass ...` shows up in `ps aux` and `/proc/<pid>/cmdline`. Put secrets in `/etc/myapp/env` (`chown root:root`, `chmod 600`)—`systemd` reads `EnvironmentFile` as root before dropping privileges to `User=myapp`, so even a compromised app process cannot read the file off disk! (See our [single-VPS Linux hardening guide](@/posts/linux-server-hardening-and-zero-downtime-vps-deploys.md).)

### 4. `ProtectSystem=strict` + explicit `ReadWritePaths`
`ProtectSystem=strict` mounts the entire filesystem read-only for your service, except the single state directory you explicitly allow (`ReadWritePaths=/var/lib/myapp`). Even if an attacker finds an arbitrary file-write bug in your web app, they cannot touch `/etc`, `/opt/myapp/bin`, or Caddy configs.

### 5. `LimitNOFILE=65536`
Default Linux file-descriptor limits (`1024`) are tiny for an async Rust or Node server handling concurrent HTTP keep-alive connections and database pools—raise `LimitNOFILE` explicitly before load testing!

## Verify your unit file before deploying

Run these four commands on your VPS every time you edit a unit file:

```bash
# 1. Reload unit definitions
sudo systemctl daemon-reload

# 2. Check syntax & catch typos in directive names
sudo systemd-analyze verify /etc/systemd/system/myapp.service

# 3. Audit kernel sandboxing score (aim for < 2.0 SAFE)
sudo systemd-analyze security myapp.service

# 4. Enable on boot, start, and inspect live logs
sudo systemctl enable --now myapp.service
journalctl -u myapp.service -n 50 --no-pager
```

Pair this hardened `systemd` unit with our [Caddy + Cloudflare `525`/`526`/`502` troubleshooting & `Caddyfile` blueprint](@/posts/fixing-cloudflare-error-525-526-and-caddy-502-bad-gateway.md) and you have a production-grade single-VPS stack you can audit in five minutes.

## Frequently asked questions

**Why does a `systemd` web service fail on reboot even though `systemctl start` worked?**
If a unit only specifies `After=network.target`, `systemd` may start your service before network interfaces or DNS resolvers are actually configured. Use `After=network-online.target` and `Wants=network-online.target` (and configure `Restart=on-failure` with a `RestartSec` backoff) so boot races recover cleanly.

**How do you prevent `systemd` from crash-looping a broken binary forever?**
Set `StartLimitIntervalSec=60` and `StartLimitBurst=5` in the `[Unit]` section alongside `Restart=on-failure` and `RestartSec=3` in `[Service]`. That lets transient glitches recover automatically while halting a truly broken deploy cleanly instead of pegging CPU and filling logs.

**How should secrets be passed to a `systemd` service?**
Store secrets in a root-only (`chmod 600`) environment file under `/etc/<service>/env` and load it via `EnvironmentFile=/etc/<service>/env`. Never put secrets on the `ExecStart` command line, where any local user can read them in `ps aux`.

**How do you audit how hardened a `systemd` unit file actually is?**
Run `systemd-analyze security <service>.service` on your Linux VPS. It scores every missing sandboxing directive (filesystem protection, capabilities, syscall filters) from `0.0` (most hardened) to `10.0` (wide open).
