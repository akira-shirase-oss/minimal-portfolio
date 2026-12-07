+++
title = "Docker Compose + Postgres: production-ready local & VPS setup"
description = "What Docker Compose is, how docker compose up works, and a clean PostgreSQL Docker Compose template with healthchecks, named volumes, and security."
date = 2026-12-05T10:35:00-05:00

[taxonomies]
tags = ["architecture", "postgres", "security", "reliability"]

[extra]
noindex = true
kind = "guide"
seo_title = "Docker Compose + Postgres Guide: Setup, Volumes & Traps"
related = ["docker-security-best-practices-production", "isolating-postgresql-for-ai-coding-agents", "linux-server-hardening-and-zero-downtime-vps-deploys"]

[[extra.faqs]]
q = "What is Docker Compose used for?"
a = "Docker Compose is a tool for defining and running multi-container Docker applications from a single YAML file (compose.yaml). Instead of typing long docker run commands with flags for ports, volumes, networks, and environment variables, one command (docker compose up -d) starts your entire stack reproducibly."

[[extra.faqs]]
q = "What is the difference between docker-compose and docker compose?"
a = "docker-compose (with a hyphen) was the legacy standalone Python v1 CLI, which is deprecated. docker compose (with a space) is the modern Go v2 plugin built directly into the Docker CLI. Use docker compose and name your file compose.yaml."

[[extra.faqs]]
q = "How do you keep PostgreSQL data when a Docker container restarts?"
a = "Mount a named Docker volume (such as pgdata:/var/lib/postgresql/data) in your compose.yaml. Named volumes survive docker compose down and container upgrades; only docker compose down -v deletes them."

[[extra.faqs]]
q = "Why does my app fail to connect to Postgres right after docker compose up?"
a = "A standard depends_on only waits for the Postgres container to start, not for PostgreSQL to finish initializing and accept TCP connections. Add a pg_isready healthcheck to the Postgres service and use condition: service_healthy in depends_on."
+++

Running one container with `docker run` is easy. Running an app, a PostgreSQL database, a background worker, and a shared private network by typing four 200-character shell commands—without accidentally publishing port `5432` to the public internet—is where setups quietly break.

**Docker Compose** lets you declare your entire multi-container stack (services, networks, volumes, healthchecks, and environment variables) in one version-controlled `compose.yaml` file and bring it up with a single `docker compose up -d`.

Here is a clean, battle-tested **Docker Compose + PostgreSQL** setup that works identically on a developer laptop and a single VPS, along with the five Docker Compose mistakes that cause data loss, broken startups, or accidental public DB exposure.

## What Docker Compose actually manages

| Concept | What it does | Why it matters in practice |
|---|---|---|
| **Services** | Each container role (`db`, `api`, `worker`) | Reproducible image tags, restart policies, and resource caps |
| **Networks** | Private DNS bridge between containers | Your `api` reaches Postgres at hostname `db:5432` without exposing Postgres to the internet |
| **Volumes** | Persistent storage outside the container filesystem | Your database survives container recreates and image upgrades |
| **Healthchecks** | Real readiness probes (`pg_isready`, `/healthz`) | Prevents your API from crash-looping while Postgres is still booting |

## Production-sane `compose.yaml` for App + PostgreSQL

Save this as `compose.yaml` (the modern standard name; `docker-compose.yml` still works too) and put secrets in a git-ignored `.env` file:

```yaml
services:
  db:
    image: postgres:17.2-alpine
    restart: unless-stopped
    environment:
      POSTGRES_DB: ${POSTGRES_DB:-app}
      POSTGRES_USER: ${POSTGRES_USER:-app}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD in .env}
    # Bind to loopback only! Never write "5432:5432" on a public VPS.
    ports:
      - "127.0.0.1:5432:5432"
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U ${POSTGRES_USER:-app} -d ${POSTGRES_DB:-app}"]
      interval: 5s
      timeout: 3s
      retries: 10
      start_period: 10s
    shm_size: 256mb

  api:
    build: .
    restart: unless-stopped
    depends_on:
      db:
        condition: service_healthy
    environment:
      # Notice the hostname is the service name ("db"), NOT localhost!
      DATABASE_URL: postgres://${POSTGRES_USER:-app}:${POSTGRES_PASSWORD}@db:5432/${POSTGRES_DB:-app}
    ports:
      - "127.0.0.1:8080:8080"
    read_only: true
    tmpfs:
      - /tmp
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true

volumes:
  pgdata:
```

Notice four deliberate choices that most quickstart snippets skip:
1. **`postgres:17.2-alpine` pinned version** instead of `postgres:latest` — PostgreSQL major versions (16 → 17) have incompatible on-disk data directories; an accidental `latest` pull refuses to boot your existing volume.
2. **`127.0.0.1:5432:5432` loopback binding** — Docker bypasses standard `ufw` firewall rules on Linux! Writing bare `"5432:5432"` publishes Postgres to `0.0.0.0` (the entire public internet). Always prefix `127.0.0.1:` (or remove `ports:` entirely on a VPS when only containers talk to `db`).
3. **`condition: service_healthy` + `pg_isready`** — guarantees `api` only starts after Postgres actually accepts SQL connections.
4. **`shm_size: 256mb`** — Docker's default `/dev/shm` is only 64 MB, which causes PostgreSQL parallel queries to crash with `could not resize shared memory segment`.

## Essential `docker compose` commands you use every day

```bash
# Start everything in the background (rebuilding changed images)
docker compose up -d --build

# Check container status and healthchecks
docker compose ps

# Follow logs for one service (last 100 lines)
docker compose logs -f --tail=100 api

# Open an interactive psql shell inside the Postgres container
docker compose exec db psql -U app -d app

# Stop containers WITHOUT deleting database volumes
docker compose down

# DANGER: stop containers AND wipe named volumes (local dev reset only!)
docker compose down -v
```

## Five Docker + Postgres mistakes that bite developers

### 1. Using `localhost` inside the app container to reach Postgres
Inside the `api` container, `localhost` means *the `api` container itself*, not your host machine and not the `db` container. Always connect using the Compose service name (`db:5432`). Compose runs an internal DNS server automatically on the project network.

### 2. Publishing `"5432:5432"` on a VPS thinking UFW blocks it
On Linux, Docker inserts `iptables` rules in the `DOCKER` chain *before* UFW's `INPUT` rules. Unless you bind explicitly to `127.0.0.1:5432:5432` (or omit `ports:` altogether), your Postgres container is exposed directly to the public internet even when `ufw status` says port 5432 is denied. See our full [Docker security best practices](@/posts/docker-security-best-practices-production.md) checklist for verification commands.

### 3. Running `docker compose down -v` without realizing `-v` wipes Postgres
`docker compose down` stops and removes containers and networks, keeping your `pgdata` volume safe. Adding `-v` deletes every named volume declared in `compose.yaml`. Never put `-v` in a deploy script.

### 4. Sharing one local Postgres database across coding agents and tests
If an AI coding agent or integration test runs `TRUNCATE` or tests a bad migration against your shared dev volume, it can corrupt your local state. Use isolated per-agent schemas or ephemeral test containers—see [how to isolate PostgreSQL for AI coding agents](@/posts/isolating-postgresql-for-ai-coding-agents.md).

### 5. Treating `docker compose` on a single VPS as a replacement for backups
Named volumes live on one disk. Always run scheduled logical backups (`pg_dump` to off-box object storage) and verify restores regularly:

```bash
docker compose exec -T db pg_dump -U app -Fc app > backup-$(date +%Y%m%d).dump
```

(Pass `-T` so `docker compose exec` disables pseudo-TTY allocation when redirecting binary output.)

## Frequently asked questions

**What is Docker Compose used for?**
Docker Compose is a tool for defining and running multi-container Docker applications from a single YAML file (`compose.yaml`). Instead of typing long `docker run` commands with flags for ports, volumes, networks, and environment variables, one command (`docker compose up -d`) starts your entire stack reproducibly.

**What is the difference between `docker-compose` and `docker compose`?**
`docker-compose` (with a hyphen) was the legacy standalone Python v1 CLI, which is deprecated. `docker compose` (with a space) is the modern Go v2 plugin built directly into the Docker CLI. Use `docker compose` and name your file `compose.yaml`.

**How do you keep PostgreSQL data when a Docker container restarts?**
Mount a named Docker volume (such as `pgdata:/var/lib/postgresql/data`) in your `compose.yaml`. Named volumes survive `docker compose down` and container upgrades; only `docker compose down -v` deletes them.

**Why does my app fail to connect to Postgres right after `docker compose up`?**
A standard `depends_on` only waits for the Postgres container to start, not for PostgreSQL to finish initializing and accept TCP connections. Add a `pg_isready` healthcheck to the Postgres service and use `condition: service_healthy` in `depends_on`.
