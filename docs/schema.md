# Schema design (Milestone 1)

The schema was designed from the requirements before any application code. Its job is to make invalid money states impossible, or at least impossible to commit. The migrations in `migrations/` build all of it from an empty database.

## 1. Noun list: what became a table and why

Every noun in the requirements, and the decision. A noun becomes a table when we need to store several facts about it, or many of it per something else.

| Noun (from the requirements) | Table? | Why |
|---|---|---|
| platform | no | There is exactly one. Nothing to store per platform. |
| **user** | **`users`** | Many users, each with several facts (name, email, phone, KYC status). |
| name, email, phone | no, attributes of `users` | Single-valued facts about one user. |
| KYC status | no, attribute `users.kyc_status` | One value from a fixed set (`pending`, `verified`, `rejected`), enforced by CHECK. It would become a table only if we stored KYC documents or a history of checks. |
| **wallet** (main, savings) | **`accounts`** (`kind = 'user_wallet'`) | Many per user, each with a balance and a status. |
| **system account** (cash-in, cash-out, fee revenue) | **`accounts`** (`kind = 'system'`) | Same shape as a wallet as far as the ledger is concerned. Stored in the same table (see README, design question 2). The three rows are inserted by the migration, along with `interchange` for the sharding stretch. |
| currency | no, attribute `accounts.currency` | INR only, so `CHECK (currency = 'INR')`. A `currencies` table would add nothing until a second currency exists, and then FX needs much more than a table. |
| **transfer** | **`transfers`** | The business event. Many of them, each with type, status, amount and time. |
| type (top-up, peer transfer, withdrawal, fee, reversal) | no, attribute with CHECK | A fixed, code-defined set. A lookup table would not let anyone add a type without code anyway. |
| status | no, attribute with CHECK + trigger | Same reasoning. Allowed transitions are enforced by a trigger. |
| amount | no, attribute | `BIGINT` paise, `CHECK (amount > 0)`. |
| created time | no, attribute | `created_at TIMESTAMPTZ`. |
| **ledger entry** | **`ledger_entries`** | Two or more per transfer, each a debit or credit on one account. |
| debit / credit | no, attribute `direction` | One of two values; the amount is always positive. |
| reversal ("points to the original") | no new table | A reversal *is* a transfer (`type = 'reversal'`) plus a self-reference `reverses_transfer_id`. |
| fee | no new table | A fee is a transfer (`type = 'fee'`) linked to the withdrawal it was charged on by `parent_transfer_id`. |
| **idempotency key** | **`idempotency_keys`** | Several facts per key: user, key, body hash, status, saved response. |
| request body / response | no, attributes of `idempotency_keys` | Stored as a SHA-256 hash (body) and as code + exact text (response). |
| balance | attribute `accounts.balance` (wallets only) | A cached value derivable from entries. Kept for user wallets, computed for system accounts (README, design question 1). |
| statement, page | no | A query over `ledger_entries`, not stored data. |
| nightly job | **`job_locks`** | One row per job; its row lock guarantees a single concurrent run. |
| report, mismatch | **`reconciliation_runs`**, **`reconciliation_problems`** | One row per run (start, end, status, counts), one row per problem (check, id, expected, actual). |
| **fraud rule** | **`risk_rules`** | Many rules, each with code, action and thresholds. Thresholds are data, not code. |
| flag ("held for review or allowed with a flag") | **`risk_flags`** | The M:N link between transfers and the rules that fired, with its own attributes (action, details, LLM label and explanation). |
| review, admin | no | The decision is a status change on the transfer. Who made it goes in the audit log. A full admin/RBAC model is out of scope (README, assumptions). |
| question, answer | no | Statement Q&A is stateless. The idempotency key stores the response for retries. |
| **audit log** of status changes | **`transfer_status_history`** | Many rows per transfer: old status, new status, who, why, when. Written by a trigger, so no code path can skip it. |
| (assumption) fee amount | **`platform_settings`** | The withdrawal fee is a configurable number, not a constant in code. |
| (stretch) cross-shard transfer | **`cross_shard_transfers`**, **`cross_shard_receipts`** | Saga state on the sender's and receiver's shard. See `docs/sharding.md`. |

Naming: plural snake_case tables, singular columns, and every table has a system-generated `BIGINT` primary key. The only exceptions are `job_locks` and `platform_settings`, which are keyed by a fixed code we choose, and the cross-shard tables, keyed by a UUID saga id that must be the same on two databases.

## 2. Cardinality, from both sides

| Pair | Left to right | Right to left | Result | Foreign key placed on |
|---|---|---|---|---|
| users – accounts | a user has 0..many wallets | a wallet belongs to exactly 1 user; a system account to none | 1 : M (optional on the account side) | `accounts.user_id` (nullable; CHECK ties it to `kind`) |
| accounts – ledger_entries | an account has 0..many entries | an entry is on exactly 1 account | 1 : M | `ledger_entries.account_id` |
| transfers – ledger_entries | a transfer has 0 (held/rejected) or ≥ 2 (posted) entries | an entry belongs to exactly 1 transfer | 1 : M | `ledger_entries.transfer_id` |
| accounts – transfers (source) | an account is the source of 0..many transfers | a transfer has exactly 1 source | 1 : M | `transfers.from_account_id` |
| accounts – transfers (destination) | an account receives 0..many transfers | a transfer has exactly 1 destination | 1 : M | `transfers.to_account_id` |
| transfers – transfers (reversal) | a transfer is reversed at most once | a reversal reverses exactly 1 transfer | 1 : 0..1 | `transfers.reverses_transfer_id`, `UNIQUE` (the reversing side, which is optional) |
| transfers – transfers (fee) | a withdrawal has 0..1 fee transfer | a fee belongs to exactly 1 transfer | 1 : M in the schema (0..1 in practice) | `transfers.parent_transfer_id` |
| transfers – risk_rules | a transfer can trigger many rules | a rule can flag many transfers | **M : N** | mapping table **`risk_flags`** (`UNIQUE (transfer_id, rule_id)`) |
| transfers – transfer_status_history | a transfer has 1..many status rows | a row is about exactly 1 transfer | 1 : M | `transfer_status_history.transfer_id` |
| users – idempotency_keys | a user has 0..many keys | a key belongs to 0..1 user (NULL = anonymous/admin) | 1 : M | `idempotency_keys.user_id`, `UNIQUE NULLS NOT DISTINCT (user_id, key)` |
| reconciliation_runs – reconciliation_problems | a run has 0..many problems | a problem belongs to exactly 1 run | 1 : M | `reconciliation_problems.run_id` |

Why `from_account_id` / `to_account_id` on `transfers` when the entries already say who was debited and credited: they record the *intent* of the event, which held transfers need (they have no entries yet), and they make the "who did I pay" queries for fraud rules and statement Q&A a single indexed lookup. The entries remain the source of truth for money. The reconciliation job checks that each transfer's entries add up to its `amount`.

## 3. ER diagram

```mermaid
erDiagram
    users ||--o{ accounts : "owns (wallets)"
    users ||--o{ idempotency_keys : "sends"
    accounts ||--o{ ledger_entries : "is debited/credited by"
    accounts ||--o{ transfers : "from_account_id"
    accounts ||--o{ transfers : "to_account_id"
    transfers ||--o{ ledger_entries : "is recorded as"
    transfers |o--o| transfers : "reverses_transfer_id (UNIQUE)"
    transfers ||--o{ transfers : "parent_transfer_id (fee)"
    transfers ||--|{ transfer_status_history : "audit log"
    transfers ||--o{ risk_flags : "flagged by"
    risk_rules ||--o{ risk_flags : "fires as"
    reconciliation_runs ||--o{ reconciliation_problems : "finds"

    users {
        bigint id PK
        text name
        text email UK "lower(email)"
        text phone UK
        text kyc_status "pending|verified|rejected"
        timestamptz created_at
    }
    accounts {
        bigint id PK
        text kind "user_wallet|system"
        bigint user_id FK "NULL for system accounts"
        text system_code UK "cash_in|cash_out|fee_revenue|interchange"
        text name
        char currency "INR only"
        bigint balance "paise; wallets only, >= 0"
        text status "active|frozen|closed"
        timestamptz created_at
    }
    transfers {
        bigint id PK
        text type "topup|p2p|withdrawal|fee|reversal"
        text status "held|completed|rejected|reversed"
        bigint amount "paise, > 0"
        bigint from_account_id FK
        bigint to_account_id FK
        bigint reverses_transfer_id FK "UNIQUE"
        bigint parent_transfer_id FK
        bigint initiated_by_user_id FK
        text note "user input, <= 280"
        timestamptz created_at
        timestamptz updated_at
    }
    ledger_entries {
        bigint id PK
        bigint transfer_id FK
        bigint account_id FK
        text direction "debit|credit"
        bigint amount "paise, > 0"
        bigint balance_after "wallets only"
        timestamptz created_at
    }
    transfer_status_history {
        bigint id PK
        bigint transfer_id FK
        text old_status
        text new_status
        text changed_by "app.actor"
        text reason
        timestamptz changed_at
    }
    idempotency_keys {
        bigint id PK
        bigint user_id FK "UNIQUE (user_id, key)"
        uuid key
        text request_hash "SHA-256"
        text status "in_progress|completed"
        int response_code
        text response_body "exact bytes"
        timestamptz created_at
    }
    risk_rules {
        bigint id PK
        text code UK
        text action "hold|flag"
        text_array applies_to
        bigint amount_threshold
        int count_threshold
        int window_seconds
        boolean enabled
    }
    risk_flags {
        bigint id PK
        bigint transfer_id FK
        bigint rule_id FK
        text action
        jsonb details
        text llm_label "likely_ok|review|likely_fraud"
        text llm_explanation
    }
    reconciliation_runs {
        bigint id PK
        text status "passed|failed|error"
        timestamptz started_at
        timestamptz finished_at
        int problems_found
    }
    reconciliation_problems {
        bigint id PK
        bigint run_id FK
        text check_name
        bigint entity_id
        bigint expected
        bigint actual
    }
    job_locks {
        text job_name PK
        timestamptz last_started_at
    }
```

(`platform_settings`, `cross_shard_transfers` and `cross_shard_receipts` are left out of the diagram for readability.)

## 4. What the database enforces by itself

| Rule | How |
|---|---|
| Amounts are positive; direction is separate | `ledger_entries.amount BIGINT CHECK (amount > 0)` + `direction CHECK IN ('debit','credit')` |
| Money is whole paise, never floating point | Every money column is `BIGINT` |
| A user wallet never goes below zero; system accounts may | `accounts_balance_ck`: `(kind='user_wallet' AND balance >= 0) OR (kind='system' AND balance IS NULL)` |
| Wallets have an owner, system accounts do not | `accounts_owner_ck` |
| Ledger entries are append-only | `BEFORE UPDATE OR DELETE` row trigger and `BEFORE TRUNCATE` statement trigger raise an error, for every role including the owner |
| Every posted transfer balances: Σdebits = Σcredits = amount, ≥ 2 lines | `DEFERRABLE INITIALLY DEFERRED` constraint triggers on `ledger_entries` (insert) and `transfers` (insert / status change), checked at `COMMIT` |
| A completed or reversed transfer has entries; a held or rejected one has none | same deferred check |
| Status changes follow `held→completed`, `held→rejected`, `completed→reversed` only; nothing else on a transfer may change; transfers are never deleted | `transfers_guard_update` / `transfers_no_delete` triggers |
| Every status change is audited with who and why | `transfers` triggers insert into `transfer_status_history`, reading `app.actor` / `app.reason` set with `set_config(..., true)` inside the transaction |
| A transfer is reversed at most once | `UNIQUE (reverses_transfer_id)` |
| An idempotency key is unique per user | `UNIQUE NULLS NOT DISTINCT (user_id, key)` (PostgreSQL 15+) |
| Email and phone are unique but are not keys | `UNIQUE INDEX ON users (lower(email))`, `UNIQUE INDEX ON users (phone)` |

The only way past these guards is a superuser setting `session_replication_role = replica`, which disables triggers. The reconciliation test uses exactly that to simulate someone editing the database by hand, and the nightly job catches it.

## 5. Indexes, and what each is for

Every index slows down writes. Measured in `docs/performance.md`: inserting 200,000 ledger lines took 206 ms with only the primary key, 449 ms with one secondary index and 755 ms with two. So each index here serves a real query:

| Index | Serves |
|---|---|
| `ledger_entries (account_id, created_at DESC, id DESC)` | the statement, newest first, offset or cursor; per-wallet balance recomputation |
| `ledger_entries (transfer_id)` | joining a transfer to its lines; the deferred balance check at every COMMIT; orphan checks |
| `transfers (from_account_id, created_at)` | fraud rules `velocity` and `daily_outflow_limit`; "sent" statement questions |
| `transfers (to_account_id, created_at)` | "received" statement questions; the flag explainer's last-10 lookup |
| `transfers (from_account_id, to_account_id) WHERE status='completed'` | fraud rule `new_payee_large` (index-only probe) |
| `transfers (created_at) WHERE status='held'` | the admin review queue (tiny partial index) |
| `risk_flags (created_at) WHERE explained_at IS NULL` | the nightly explainer's work list |
| `users (lower(email))`, `users (phone)` UNIQUE | uniqueness, and login/lookup by email or phone |
| `idempotency_keys (user_id, key)` UNIQUE, `(created_at)` | idempotency lookups; the 24-hour cleanup |

Deliberately **not** indexed: `ledger_entries (direction)` (two values, never selective), and `transfers (type)` / `transfers (status)` in general (low cardinality; only the `held` slice is worth a partial index).
