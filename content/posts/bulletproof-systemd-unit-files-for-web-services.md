+++
title = "Bulletproof systemd unit files for web services: restarts, sandboxing, and shutdown"
description = "Copy-ready Linux systemd service & timer templates for web APIs: network-online.target, strict sandboxing, zero-downtime deploys, and crash drills."
date = 2026-12-05T12:50:00-05:00
updated = 2026-12-05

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

You do not need Kubernetes or a container orchestrator to run rock-solid backend services on a Linux VPS. **`systemd` is already installed on every modern Linux server**, handles automatic restarts, memory and file-descriptor caps, structured logging (`journald`), scheduled timers, graceful `SIGTERM` draining, and kernel-level sandboxing that rivals container isolation—with zero extra daemon overhead.

Yet most tutorials ship a 9-line `.service` file running as `root` with `After=network.target`, secrets on the command line, and zero filesystem boundaries. Below is the complete, copy-ready **`systemd` service + backup timer + deploy script** setup we run for our Rust services on our shared droplet ([Colophon CMS](@/colophon/_index.md), [Service Monitor](@/service-monitor/_index.md), and [Durable Runner](@/durable-runner/_index.md)), along with the exact commands to audit sandboxing and drill `kill -9` recovery.

## Copy-ready production `systemd` unit (`/etc/systemd/system/myapp.service`)

```ini
[Unit]
Description=MyApp Production API Server
After=network-online.target
Wants=network-online.target
# Stop thrashing if a broken deploy crashes 5 times within 60 seconds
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

# Resource ceilings (MemoryHigh throttles softly before MemoryMax OOMs)
LimitNOFILE=65536
MemoryHigh=768M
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
ProtectClock=yes
ProtectHostname=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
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

## What each directive actually protects (and the 6 mistakes that cause outages)

| Directive / Setting | What it prevents | Common mistake if omitted |
|---|---|---|
| **`After=network-online.target` + `Wants=network-online.target`** | Boot races before DNS or NICs are ready | Service starts before DHCP/DNS finishes, fails DB connect on VPS reboot |
| **`StartLimitBurst=5` + `RestartSec=3`** | Infinite 100% CPU crash loops on bad deploys | Broken config fills `/var/log/journal` and locks out SSH |
| **`EnvironmentFile=/etc/myapp/env` (`0600 root:root`)** | Secret leakage in `ps aux` / `/proc/<pid>/cmdline` | Passing `--db-url` in `ExecStart` exposes passwords to every local user |
| **`MemoryHigh=768M` + `MemoryMax=1G`** | One memory-leaking service OOM-killing Caddy or other apps on a shared VPS | Linux OOM killer kills whichever process happens to have the largest RSS |
| **`ProtectSystem=strict` + `ReadWritePaths=/var/lib/myapp`** | Compromised app overwriting `/etc/caddy`, binaries, or SSH keys | Arbitrary file-write bug escalates straight to host persistence |
| **`TimeoutStopSec=30` + `KillSignal=SIGTERM`** | Abrupt `502` drops on deploy | App ignores `SIGTERM` or holds SSE streams open past 30 s → hard `SIGKILL` |

### Why `EnvironmentFile` owned by `root:root (0600)` works with `User=myapp`
`systemd` reads `/etc/myapp/env` as `root` *before* dropping privileges to `User=myapp` and injecting the variables into the process environment. That means the unprivileged `myapp` user cannot even read `/etc/myapp/env` off disk if an attacker lands a local file-read bug! Keep backups of previous env files root-only too (e.g., `/etc/myapp/env.prev` with `chmod 600`—see our [Linux VPS hardening & zero-downtime deploy guide](@/posts/linux-server-hardening-and-zero-downtime-vps-deploys.md)).

### Align `TimeoutStopSec` with your backend's graceful drain
When `systemctl restart myapp` runs, `systemd` sends `SIGTERM` and waits up to `TimeoutStopSec=30`. Make sure your Rust Axum (or Go/Node) server immediately cancels open SSE streams via a `CancellationToken` and stops accepting new sockets—otherwise every deploy stalls for 30 seconds and drops active requests ([how we dropped deploy probe failures from 3/407 to 0/411](@/posts/axum-graceful-shutdown-sse-502.md)).

## Atomic binary swap & rollback deploy script

Never overwrite a running binary in place with `scp myapp /opt/myapp/bin/myapp-server` (Linux returns `ETXTBSY: Text file busy` or leaves a half-written file if the transfer drops!). Always stage to a sibling path, `mv` atomically on the same filesystem, keep `.prev` for 2-second rollback, and probe `/healthz`:

```bash
#!/usr/bin/env bash
set -euo pipefail

BIN="/opt/myapp/bin/myapp-server"
NEW="/opt/myapp/bin/myapp-server.new"
PREV="/opt/myapp/bin/myapp-server.prev"

install -m 0755 -o root -g root "$1" "$NEW"
if [ -f "$BIN" ]; then
  cp -p "$BIN" "$PREV"
fi
mv -f "$NEW" "$BIN"

sudo systemctl restart myapp.service

# Wait up to 10s for loopback health check; roll back automatically on failure
for _ in $(seq 1 20); do
  if curl -fsS http://127.0.0.1:8080/healthz >/dev/null 2>&1; then
    echo "Deploy healthy."
    exit 0
  fi
  sleep 0.5
done

echo "Health check failed! Rolling back to previous binary..." >&2
mv -f "$PREV" "$BIN"
sudo systemctl restart myapp.service
exit 1
```

## Bonus: Scheduled backups with a `systemd` timer (beats `cron`)

Unlike `cron`, a `systemd` timer logs every exit code and stdout/stderr cleanly in `journald`, enforces memory/CPU limits, prevents overlapping runs automatically, and supports `Persistent=true` (catches up if the VPS was rebooting during the scheduled minute):

```ini
# /etc/systemd/system/myapp-backup.service
[Unit]
Description=MyApp Encrypted Database Backup
After=network-online.target

[Service]
Type=oneshot
User=myapp
EnvironmentFile=/etc/myapp/backup.env
ExecStart=/opt/myapp/bin/run-backup.sh
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ReadWritePaths=/var/backups/myapp
```

```ini
# /etc/systemd/system/myapp-backup.timer
[Unit]
Description=Run MyApp Backup Daily at 03:15 UTC

[Timer]
OnCalendar=*-*-* 03:15:00 UTC
RandomizedDelaySec=10m
Persistent=true

[Install]
WantedBy=timers.target
```

Notice we use a **separate** `/etc/myapp/backup.env` holding write-only backup bucket credentials, never reusing your app's runtime media credentials.

## Cap `journald` disk usage on small VPS disks

On a 25 GB or 50 GB droplet, an unexpected error storm logged at 1,000 lines/second can silently fill `/var/log/journal` until PostgreSQL or Caddy runs out of disk space. Pin a hard cap in `/etc/systemd/journald.conf.d/limits.conf`:

```ini
[Journal]
SystemMaxUse=500M
MaxRetentionSec=14day
```

Apply it cleanly with `sudo systemctl restart systemd-journald` and inspect active disk consumption anytime via `journalctl --disk-usage`.

## Verification & crash-recovery drill (run before go-live)

Run these five checks on your VPS every time you change a unit file—including a real `kill -9` test to prove `systemd` brings the process back cleanly:

```bash
# 1. Reload unit definitions and validate syntax (catches typos in directive names)
sudo systemctl daemon-reload
sudo systemd-analyze verify /etc/systemd/system/myapp.service

# 2. Audit kernel sandboxing exposure score (aim for < 2.0 SAFE)
sudo systemd-analyze security myapp.service

# 3. Enable service + backup timer and inspect active status
sudo systemctl enable --now myapp.service myapp-backup.timer
systemctl list-timers --all | grep myapp

# 4. Real crash drill: SIGKILL the main PID and confirm recovery within 5 seconds
PID=$(systemctl show -p MainPID --value myapp.service)
sudo kill -9 "$PID"
sleep 4
systemctl is-active myapp.service && curl -fsS http://127.0.0.1:8080/healthz

# 5. Inspect structured logs from the restart
journalctl -u myapp.service -n 40 --no-pager
```

Pair this unit setup with our [Caddy + Cloudflare `525`/`526`/`502` troubleshooting & `Caddyfile` blueprint](@/posts/fixing-cloudflare-error-525-526-and-caddy-502-bad-gateway.md) and [Rust Axum production checklist](@/posts/rust-axum-production-checklist.md) for a complete, zero-orchestrator VPS deployment stack.

## Frequently asked questions

**Why does a `systemd` web service fail on reboot even though `systemctl start` worked?**
If a unit only specifies `After=network.target`, `systemd` may start your service before network interfaces or DNS resolvers are actually configured. Use `After=network-online.target` and `Wants=network-online.target` (and configure `Restart=on-failure` with a `RestartSec` backoff) so boot races recover cleanly.

**How do you prevent `systemd` from crash-looping a broken binary forever?**
Set `StartLimitIntervalSec=60` and `StartLimitBurst=5` in the `[Unit]` section alongside `Restart=on-failure` and `RestartSec=3` in `[Service]`. That lets transient glitches recover automatically while halting a truly broken deploy cleanly instead of pegging CPU and filling logs.

**How should secrets be passed to a `systemd` service?**
Store secrets in a root-only (`chmod 600`) environment file under `/etc/<service>/env` and load it via `EnvironmentFile=/etc/<service>/env`. Never put secrets on the `ExecStart` command line, where any local user can read them in `ps aux`.

**How do you audit how hardened a `systemd` unit file actually is?**
Run `systemd-analyze security <service>.service` on your Linux VPS. It scores every missing sandboxing directive (filesystem protection, capabilities, syscall filters) from `0.0` (most hardened) to `10.0` (wide open).
