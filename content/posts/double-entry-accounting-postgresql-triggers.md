+++
title = "Double-entry accounting enforced by PostgreSQL triggers"
description = "Enforce immutable, balanced double-entry accounting inside PostgreSQL with statement triggers, deferred commit checks, pg_current_xact_id(), and attack tests."
date = 2026-11-23T11:00:00-05:00
updated = 2026-12-05

[taxonomies]
tags = ["postgres", "databases", "reliability", "architecture"]

[extra]
kind = "guide"
related = ["stripe-idempotency-keys-and-retry-safety", "idempotency-keys-in-postgresql", "postgresql-pg-temp-search-path-trigger-hijacking"]

[[extra.faqs]]
q = "Why enforce double-entry accounting with PostgreSQL triggers instead of application code?"
a = "Application code can be bypassed by a buggy background worker, migration script, or partial retry. A statement-level balance trigger plus a DEFERRABLE INITIALLY DEFERRED PostgreSQL constraint trigger guarantees at COMMIT time that every journal entry's debits equal credits and blocks UPDATE/DELETE mutations on posted rows."

[[extra.faqs]]
q = "How should money amounts be stored in PostgreSQL?"
a = "Store money as signed integer minor units (BIGINT cents/paise/yen) or exact NUMERIC alongside an explicit currency code—never floating-point FLOAT or DOUBLE PRECISION, which introduce binary rounding errors."

[[extra.faqs]]
q = "How do you fix a mistake in an immutable double-entry ledger?"
a = "Never UPDATE or DELETE a posted ledger line. Insert a new reversing journal entry with opposite debit/credit amounts referencing the original entry ID so balances self-correct while preserving the complete audit trail."

[[extra.faqs]]
q = "Why pin SET search_path on PostgreSQL ledger trigger functions?"
a = "Without an explicit search_path (or fully schema-qualified table names inside pg_catalog), a caller who creates a malicious pg_temp table can hijack unqualified references inside a trigger function."
+++

If your accounting invariant ("every journal entry balances to zero, and posted entries are never edited") lives only in application code, it is a polite convention, not a guarantee. One buggy background job, one rushed SQL hotfix, or one partial retry during a deploy can silently corrupt a balance—and you won't find out until reconciliation fails weeks later.

In [Payment Sandbox](@/payment-sandbox/_index.md), **PostgreSQL itself enforces the entire double-entry journal** (`0001_spine.sql`). Even a direct `psql` connection cannot `UPDATE` or `DELETE` a posted line, post an unbalanced entry, leave an empty entry header behind, or sneak two extra offsetting lines onto an entry from last week.

Here is the complete PostgreSQL schema, the exact trigger functions, how we read fast drift-free balances without mutable balance columns, and the negative SQL tests that prove every invariant holds.

## The five ledger invariants enforced inside PostgreSQL

| Invariant | Custom SQLSTATE | How PostgreSQL enforces it |
|---|---|---|
| **1. Append-only history** | `PSJ01` | `BEFORE UPDATE OR DELETE` + `BEFORE TRUNCATE` triggers refuse every mutation on `journal_entries` and `journal_lines` |
| **2. Database-owned time & xact ID** | — | `BEFORE INSERT` overwrites `posted_at := now()` and `created_xact := pg_current_xact_id()` so apps cannot backdate entries |
| **3. Balanced lines in same transaction** | `PSJ02` | `AFTER INSERT ... REFERENCING NEW TABLE` statement trigger enforces `sum(amount_minor) = 0`, `count(*) >= 2`, and `e.created_xact = pg_current_xact_id()` |
| **4. No empty journal headers at commit** | `PSJ03` | `DEFERRABLE INITIALLY DEFERRED` constraint trigger verifies at `COMMIT` that every new header actually received its lines |
| **5. Currency & chart integrity** | `23503` | Composite foreign keys prevent mixing USD and EUR lines inside one entry or posting to nonexistent accounts |

## Step 1: Core immutable journal tables

Store money in signed `BIGINT` minor units (cents for USD, paise for INR, yen for JPY—never `FLOAT`/`DOUBLE PRECISION`) with `CHECK (amount_minor <> 0)` so zero-value noise lines cannot pollute the ledger:

```sql
CREATE TABLE journal_entries (
    project_id   uuid        NOT NULL,
    id           uuid        NOT NULL,
    currency     char(3)     NOT NULL,
    reference    text        NOT NULL,
    posted_at    timestamptz NOT NULL DEFAULT now(),
    created_xact xid8        NOT NULL DEFAULT pg_current_xact_id(),
    PRIMARY KEY (project_id, id),
    UNIQUE (project_id, id, currency)
);

CREATE TABLE journal_lines (
    project_id   uuid    NOT NULL,
    id           uuid    NOT NULL,
    entry_id     uuid    NOT NULL,
    currency     char(3) NOT NULL,
    account_kind text    NOT NULL,
    amount_minor bigint  NOT NULL CHECK (amount_minor <> 0),
    PRIMARY KEY (project_id, id),
    FOREIGN KEY (project_id, entry_id, currency)
        REFERENCES journal_entries (project_id, id, currency)
);
```

Notice the composite foreign key `(project_id, entry_id, currency)`: PostgreSQL guarantees at the schema level that a single entry can never mix two currencies or cross project boundaries!

## Step 2: Append-only, balance, and deferred empty-header triggers

Here is the exact trigger structure from `planned/payment-sandbox/crates/sandbox-db/migrations/0001_spine.sql` (remember to guard against [`pg_temp` search_path trigger hijacking](@/posts/postgresql-pg-temp-search-path-trigger-hijacking.md) by qualifying table names explicitly with `public.` and pinning safe `search_path` rules compatible with [Neon non-superuser migrations](@/posts/neon-postgres-migrations-without-superuser.md)):

```sql
-- 1. Refuse every UPDATE, DELETE, or TRUNCATE on posted journal records
CREATE FUNCTION public.journal_refuse_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'the journal is append-only: % on % refused', TG_OP, TG_TABLE_NAME
        USING ERRCODE = 'PSJ01',
              HINT = 'correct a posted entry with a reversing entry';
END
$$;

CREATE TRIGGER journal_entries_append_only
    BEFORE UPDATE OR DELETE ON public.journal_entries
    FOR EACH ROW EXECUTE FUNCTION public.journal_refuse_change();

CREATE TRIGGER journal_entries_no_truncate
    BEFORE TRUNCATE ON public.journal_entries
    FOR EACH STATEMENT EXECUTE FUNCTION public.journal_refuse_change();

CREATE TRIGGER journal_lines_append_only
    BEFORE UPDATE OR DELETE ON public.journal_lines
    FOR EACH ROW EXECUTE FUNCTION public.journal_refuse_change();

CREATE TRIGGER journal_lines_no_truncate
    BEFORE TRUNCATE ON public.journal_lines
    FOR EACH STATEMENT EXECUTE FUNCTION public.journal_refuse_change();
```

```sql
-- 2. Statement-level balance + same-transaction check on every multi-row INSERT
CREATE FUNCTION public.journal_lines_check_balance() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    offending uuid;
BEGIN
    SELECT e.id INTO offending
      FROM (SELECT DISTINCT project_id, entry_id FROM new_lines) touched
      JOIN public.journal_entries e
        ON e.project_id = touched.project_id AND e.id = touched.entry_id
      JOIN public.journal_lines l
        ON l.project_id = touched.project_id AND l.entry_id = touched.entry_id
     GROUP BY e.project_id, e.id, e.created_xact
    HAVING sum(l.amount_minor) <> 0
        OR count(*) < 2
        OR e.created_xact <> pg_current_xact_id()
     LIMIT 1;

    IF FOUND THEN
        RAISE EXCEPTION 'journal entry % is unbalanced, has < 2 lines, or was posted earlier', offending
            USING ERRCODE = 'PSJ02';
    END IF;
    RETURN NULL;
END
$$;

CREATE TRIGGER journal_lines_balanced
    AFTER INSERT ON public.journal_lines
    REFERENCING NEW TABLE AS new_lines
    FOR EACH STATEMENT EXECUTE FUNCTION public.journal_lines_check_balance();
```

```sql
-- 3. Deferred constraint trigger: reject committing a header with zero lines!
CREATE FUNCTION public.journal_entry_require_lines() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM public.journal_lines l
         WHERE l.project_id = NEW.project_id
           AND l.entry_id = NEW.id
    ) THEN
        RAISE EXCEPTION 'journal entry % committed with zero lines', NEW.id
            USING ERRCODE = 'PSJ03';
    END IF;
    RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER journal_entries_must_have_lines
    AFTER INSERT ON public.journal_entries
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.journal_entry_require_lines();
```

Look closely at `e.created_xact <> pg_current_xact_id()`. Without that check, a buggy script could insert two extra offsetting lines (`+500` and `-500`) onto an already-closed entry from last Tuesday—silently rewriting historical account activity while still summing to zero!

## Step 3: Posting a payment (and reversing a mistake) cleanly

Always insert the entry header and all its offsetting lines inside one transaction, guarded by an [idempotency key](@/posts/stripe-idempotency-keys-and-retry-safety.md) so network retries never post the same payment twice:

```sql
BEGIN;

INSERT INTO public.journal_entries (project_id, id, currency, reference)
VALUES ($1, $2, 'USD', 'pay_98421:capture');

INSERT INTO public.journal_lines (project_id, id, entry_id, currency, account_kind, amount_minor)
VALUES
    ($1, gen_random_uuid(), $2, 'USD', 'customer_clearing', -4900),
    ($1, gen_random_uuid(), $2, 'USD', 'merchant_available',  4758),
    ($1, gen_random_uuid(), $2, 'USD', 'platform_fees',        142);

COMMIT;
```

Check the math: `-4900 + 4758 + 142 = 0`. If any single cent is off, `PSJ02` aborts the entire transaction automatically. To refund or correct a mistake later, post a brand-new reversing entry (`+4900 / -4758 / -142`) referencing the original `entry_id`.

## Step 4: Fast, drift-free balances without mutable balance columns

Never store a mutable `accounts.balance` column that can drift out of sync with `journal_lines`. Compute balances directly from the immutable journal backed by a covering index:

```sql
CREATE INDEX journal_lines_by_account
    ON public.journal_lines (project_id, currency, account_kind)
    INCLUDE (amount_minor);

-- Served via fast Index-Only Scan with zero drift!
SELECT account_kind, coalesce(sum(amount_minor), 0) AS balance_minor
FROM public.journal_lines
WHERE project_id = $1 AND currency = 'USD'
GROUP BY account_kind;
```

Because `amount_minor` sits in `INCLUDE`, PostgreSQL serves balance queries via an **index-only scan** (as long as `autovacuum` keeps the visibility map fresh—see our [indexing & VACUUM guide](@/posts/postgresql-indexing-explain-analyze-and-vacuum-guide.md)), and every single cent of any balance can be explained directly by the exact `journal_lines` that created it.

## Prove every trigger invariant with negative tests

Before trusting a ledger in production, run five automated SQL assertions and verify the exact SQLSTATE returned:
1. Insert a single `+1000` line → assert `PSJ02` and `0` rows saved.
2. Insert a `journal_entries` header with no lines and `COMMIT` → assert `PSJ03`.
3. Run `UPDATE journal_lines SET amount_minor = 0` → assert `PSJ01`.
4. Run `DELETE FROM journal_entries` or `TRUNCATE journal_lines` → assert `PSJ01`.
5. In a *second* transaction, insert `+500` and `-500` referencing a previously committed `entry_id` → assert `PSJ02` (`created_xact <> pg_current_xact_id()`).

## Frequently asked questions

**Why enforce double-entry accounting with PostgreSQL triggers instead of application code?**
Application code can be bypassed by a buggy background worker, migration script, or partial retry. A statement-level balance trigger plus a `DEFERRABLE INITIALLY DEFERRED` PostgreSQL constraint trigger guarantees at `COMMIT` time that every journal entry's debits equal credits and blocks `UPDATE`/`DELETE` mutations on posted rows.

**How should money amounts be stored in PostgreSQL?**
Store money as signed integer minor units (`BIGINT` cents/paise/yen) or exact `NUMERIC` alongside an explicit currency code—never floating-point `FLOAT` or `DOUBLE PRECISION`, which introduce binary rounding errors.

**How do you fix a mistake in an immutable double-entry ledger?**
Never `UPDATE` or `DELETE` a posted ledger line. Insert a new reversing journal entry with opposite debit/credit amounts referencing the original entry ID so balances self-correct while preserving the complete audit trail.

**Why pin `SET search_path` on PostgreSQL ledger trigger functions?**
Without an explicit `search_path` (or fully schema-qualified table names inside `pg_catalog`), a caller who creates a malicious `pg_temp` table can hijack unqualified references inside a trigger function.
