+++
title = "Python + SQLite in production: WAL mode, busy_timeout, and concurrency traps"
description = "How to run Python sqlite3 reliably in production: WAL mode, busy_timeout, BEGIN IMMEDIATE, foreign keys, avoiding database is locked errors, and backups."
date = 2026-12-05T11:35:00-05:00

[taxonomies]
tags = ["databases", "reliability", "architecture"]

[extra]
noindex = true
kind = "guide"
seo_title = "Python SQLite in Production: WAL Mode & Lock Error Fixes"
related = ["sqlite-vs-postgresql-in-production", "rust-vs-python-backend-and-ai-harnesses", "postgresql-vs-mysql-production-comparison"]

[[extra.faqs]]
q = "Why does Python sqlite3 throw 'OperationalError: database is locked'?"
a = "Two default SQLite behaviors cause most lock errors: journal_mode defaults to DELETE (blocking readers during writes) and busy_timeout defaults to 5 seconds or 0 depending on setup—plus deferred transactions that upgrade from read to write mid-transaction fail immediately with SQLITE_BUSY without waiting. Enable WAL mode, set busy_timeout, and start write transactions with BEGIN IMMEDIATE."

[[extra.faqs]]
q = "Is Python sqlite3 safe for production web apps?"
a = "Yes for single-node apps, internal tools, background monitors, and read-heavy sites when properly configured with WAL mode, foreign_keys=ON, busy_timeout, and bounded writes. Move to PostgreSQL once you need multiple horizontally scaled writer nodes or complex multi-tenant Row-Level Security."

[[extra.faqs]]
q = "Why doesn't SQLite enforce FOREIGN KEY constraints by default in Python?"
a = "For historical backward compatibility, SQLite ships with foreign key enforcement disabled on every new connection. You must execute PRAGMA foreign_keys = ON; on every connection you open."

[[extra.faqs]]
q = "How do you safely back up a live SQLite database in Python?"
a = "Never copy a live WAL-mode .db file with cp while writes are happening—you can capture a torn, corrupt file. Use Python's built-in conn.backup(dest_conn) API or sqlite3's VACUUM INTO '/path/to/snapshot.db' command for a consistent online snapshot."
+++

Python ships with SQLite built straight into the standard library (`import sqlite3`). Five lines of code give you a zero-config, zero-network-latency SQL database on disk.

Then you deploy that script behind Gunicorn or FastAPI with four workers, two requests write at the same time, and production explodes with:

```text
sqlite3.OperationalError: database is locked
```

That error is why many developers wrongly assume SQLite "cannot handle production." In reality, **SQLite's out-of-the-box defaults are tuned for 2005 single-threaded desktop apps, not concurrent servers.** (In [Service Monitor](@/service-monitor/_index.md), a properly tuned SQLite database handles millions of reads alongside continuous monitoring writes on a single node—see [SQLite vs PostgreSQL in production](@/posts/sqlite-vs-postgresql-in-production.md).)

Here is the exact **Python `sqlite3` production setup** that eliminates 95% of lock errors, silent foreign-key bugs, and corrupt backups.

## The mandatory connection setup (copy this helper)

Run these `PRAGMA` settings on **every** connection your Python app opens (`foreign_keys`, `busy_timeout`, and `synchronous` are per-connection; `journal_mode=WAL` persists in the database file):

```python
import sqlite3

def connect_db(path: str) -> sqlite3.Connection:
    # isolation_level=None puts sqlite3 in autocommit mode so YOU control
    # explicit BEGIN IMMEDIATE transactions cleanly.
    conn = sqlite3.connect(path, timeout=10.0, isolation_level=None)
    conn.row_factory = sqlite3.Row

    # 1. Enable Write-Ahead Logging (readers no longer block writers)
    conn.execute("PRAGMA journal_mode = WAL;")
    # 2. Safe durability with much faster WAL commits
    conn.execute("PRAGMA synchronous = NORMAL;")
    # 3. Wait up to 5 seconds instead of failing immediately on write contention
    conn.execute("PRAGMA busy_timeout = 5000;")
    # 4. Enforce FOREIGN KEY constraints (OFF by default in SQLite!)
    conn.execute("PRAGMA foreign_keys = ON;")
    # 5. Keep temp tables in RAM and give SQLite a reasonable cache (~32 MB)
    conn.execute("PRAGMA temp_store = MEMORY;")
    conn.execute("PRAGMA cache_size = -32000;")
    return conn
```

### Why `BEGIN IMMEDIATE` beats Python's default deferred transactions

This is the #1 hidden trap in Python `sqlite3`:

- By default, SQLite starts a `DEFERRED` transaction: a connection reads a row first (taking a shared read lock) and later runs `UPDATE` (trying to upgrade to a write lock).
- If two connections both read first and then both try to upgrade to a write lock, **SQLite cannot wait for `busy_timeout`—it deadlocks and raises `SQLITE_BUSY` immediately**, even if `busy_timeout = 30000`!

Using `isolation_level=None` with a tiny context manager that issues **`BEGIN IMMEDIATE`** acquires the single write lock up front so `busy_timeout` actually works and concurrent writers queue politely instead of crashing:

```python
from contextlib import contextmanager

@contextmanager
def write_tx(conn: sqlite3.Connection):
    conn.execute("BEGIN IMMEDIATE;")
    try:
        yield conn
        conn.execute("COMMIT;")
    except Exception:
        conn.execute("ROLLBACK;")
        raise
```

Use it for every write operation (and keep every transaction short—never call external HTTP APIs inside `with write_tx(conn):`!):

```python
with write_tx(conn) as db:
    db.execute(
        "INSERT INTO jobs (id, payload, status) VALUES (?, ?, 'pending')",
        (job_id, payload),
    )
```

## Five Python + SQLite traps to avoid

| Trap | What happens | Concrete fix |
|---|---|---|
| **1. Sharing one `sqlite3.Connection` across threads** | Crashes with `ProgrammingError` or corrupts interleaved transaction state | Use one connection per thread/worker (or a small thread-local pool), never one global connection |
| **2. String formatting SQL (`f"WHERE id = {x}"`)** | Instant SQL injection + broken quoting | Always pass parameterized tuples `(x,)` (`?` or `:name` placeholders) |
| **3. Forgetting `PRAGMA foreign_keys = ON`** | `ON DELETE CASCADE` and invalid parent IDs are silently ignored! | Set `PRAGMA foreign_keys = ON;` on every new connection and test it with a failing foreign-key insert |
| **4. Running SQLite over NFS / EFS / networked disks** | File locking (`fcntl`) breaks across network filesystems, corrupting the DB | Keep SQLite strictly on local SSD storage |
| **5. Copying `.db` with `cp` for backups** | Copies a torn state missing uncommitted `-wal` frames | Use `conn.backup()` or `VACUUM INTO` (below) |

## Safe, zero-downtime backups in Python

Never run `cp app.db backup.db` while your app is serving requests—WAL mode splits recent committed writes across `app.db`, `app.db-wal`, and `app.db-shm`. Use Python's built-in online backup API or `VACUUM INTO`:

```python
def snapshot_db(src_path: str, dst_path: str) -> None:
    with connect_db(src_path) as src:
        # Creates a compact, self-contained, transactionally consistent snapshot
        src.execute("VACUUM INTO ?;", (dst_path,))
```

Then ship `dst_path` to object storage and test restoring it regularly (or use Litestream for continuous WAL replication).

## When to stay on SQLite vs. move to PostgreSQL

- **Stay on Python + SQLite** for single-VPS apps, CLI tools, local AI harnesses, crawlers, and read-heavy services (< 100 concurrent writes/sec) where sub-millisecond local reads and zero database administration are huge wins.
- **Move to PostgreSQL** once you need multiple horizontally scaled writer servers, heavy concurrent writes, native [Row-Level Security](@/posts/postgresql-row-level-security-multi-tenant-saas.md), `JSONB` GIN indexes, or `FOR UPDATE SKIP LOCKED` multi-node job queues (see [PostgreSQL vs MySQL](@/posts/postgresql-vs-mysql-production-comparison.md) and [SQLite vs PostgreSQL](@/posts/sqlite-vs-postgresql-in-production.md)).

## Frequently asked questions

**Why does Python `sqlite3` throw `OperationalError: database is locked`?**
Two default SQLite behaviors cause most lock errors: `journal_mode` defaults to `DELETE` (blocking readers during writes) and deferred transactions that upgrade from read to write mid-transaction fail immediately with `SQLITE_BUSY` without waiting for `busy_timeout`. Enable WAL mode, set `busy_timeout`, and start write transactions with `BEGIN IMMEDIATE`.

**Is Python `sqlite3` safe for production web apps?**
Yes for single-node apps, internal tools, background monitors, and read-heavy sites when properly configured with WAL mode, `foreign_keys=ON`, `busy_timeout`, and bounded writes. Move to PostgreSQL once you need multiple horizontally scaled writer nodes or complex multi-tenant Row-Level Security.

**Why doesn't SQLite enforce `FOREIGN KEY` constraints by default in Python?**
For historical backward compatibility, SQLite ships with foreign key enforcement disabled on every new connection. You must execute `PRAGMA foreign_keys = ON;` on every connection you open.

**How do you safely back up a live SQLite database in Python?**
Never copy a live WAL-mode `.db` file with `cp` while writes are happening—you can capture a torn, corrupt file. Use Python's built-in `conn.backup(dest_conn)` API or SQLite's `VACUUM INTO '/path/to/snapshot.db'` command for a consistent online snapshot.
