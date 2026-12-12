# Stretch milestone: sharding with consistent hashing

Code: `src/sharding/hashRing.ts`, `src/sharding/shardedWallet.ts`. Tests: `tests/sharding.test.ts`, which runs against three real PostgreSQL databases. The single-database API in `src/app.ts` is unchanged. The sharded layer is a library that wraps the same transfer service, so you can see exactly what changes when the data no longer fits on one primary.

## Shard key: the user

Every user lives on exactly one shard, and all of their wallets live with them. That choice keeps the hot paths single-database:

| Operation | Shards touched |
|---|---|
| balance, statement, statement Q&A, fraud rules for a sender | 1 (the user's) |
| top-up, withdrawal | 1 |
| transfer between two users on the same shard | 1: the same `createTransfer` with the same row locks |
| transfer between users on different shards | 2, via a saga (below) |

Sharding by **wallet** would split one user's Main and Savings wallets, making "my statement" a scatter-gather and making transfers between a user's own wallets cross-shard. Sharding by **transfer** would put a wallet's balance row on one shard and its ledger lines on many.

## Consistent hashing

`HashRing` places each shard at 160 points (virtual nodes) on a 32-bit ring, using `md5("shard-name#i")`. A user goes to the first shard point clockwise from `md5("user:<id>")`.

Measured in the tests (20,000 keys):

- Four shards each get 18–32% of users (virtual nodes smooth out the arcs).
- **Adding a fifth shard moves ~20% of users, all of them onto the new shard.** Nobody moves between the existing four.
- With `id % N` instead, going from 4 to 5 shards moves **over 75%** of users, each a cross-database data migration.
- Removing a shard moves only that shard's users.

## Global ids

Ids must be unique across shards and known **before** the row exists (to pick its shard). `IdGenerator` makes time-ordered 53-bit ids (`milliseconds × 1024 + counter`), which fit a JavaScript number and a `BIGINT`. A wallet is addressed as `{ userId, walletId }`: the user id routes, the wallet id identifies.

In production this would be a Snowflake-style generator with a worker-id field, or a directory service mapping user → shard, so that users can also be moved deliberately (rebalancing hot users) rather than only by the ring.

## Cross-shard transfers: a saga through an interchange account

There is no ACID transaction across two PostgreSQL primaries (2PC with `PREPARE TRANSACTION` exists, but blocks on coordinator failure and holds row locks across the network). Instead, each shard has a system account `interchange`, and a transfer from shard A to shard B is three local transactions:

1. **Shard A, one transaction:** lock the sender (`FOR UPDATE`), check the balance, post `debit sender / credit interchange`, and insert `cross_shard_transfers(saga_id, …, status='debited')`. The saga row is written in the same transaction as the debit, so a debit without a saga record (or the reverse) can never exist. This is the transactional-outbox pattern.
2. **Shard B, one transaction:** lock the receiver, `INSERT INTO cross_shard_receipts (saga_id …) ON CONFLICT DO NOTHING`, then post `debit interchange / credit receiver`. The receipt's primary key on `saga_id` makes the credit **idempotent**: however many times step 2 is re-driven, it credits at most once. If the receiver is closed or missing, the receipt records `rejected` instead.
3. **Shard A:** lock the saga row; mark it `completed`, or, if B rejected, post a **reversal** of the step-1 debit and mark it `refunded`.

Every ledger stays balanced at every moment. Money "in flight" is visible as a positive interchange balance on A until B credits it.

**Crash recovery:** if the process dies after step 1, the saga stays `debited`. `resumePendingSagas()` re-drives steps 2 and 3 for every such saga on every shard. It is safe to run concurrently and repeatedly: the test runs it twice in parallel and then once more, and the receiver is credited exactly once.

**Global reconciliation:** `checkGlobalBooks()` checks that each shard's ledger balances on its own, and that **the sum of all shards' interchange balances equals the sum of sagas still `debited`**. That is the cross-shard version of "money never appears from nowhere".

## A deadlock we hit, and the fix

The first version of step 2 inserted the receipt row *before* locking the receiver's wallet. The receipt has a foreign key to `accounts`, and checking a foreign key takes a `FOR KEY SHARE` lock on the referenced row. Two concurrent sagas paying the same receiver each took `KEY SHARE`, then each asked for `FOR UPDATE`, which conflicts with the other's `KEY SHARE`. PostgreSQL detected the cycle and aborted one of them (`deadlock detected`). The concurrency test caught it.

The fix is the same rule as the main transfer path: **take the strongest lock you will need first, in a fixed order, before writing anything that references the row.** Step 2 now locks the receiver `FOR UPDATE` and only then inserts the receipt.

## What is not done (and would be next)

- Fraud rules on cross-shard transfers (the sender's shard can run them in step 1, but `new_payee_large` needs payee history that lives on the sender's shard only as interchange transfers).
- Wiring the router into the HTTP API (an API gateway or per-request routing by `X-User-Id`).
- Online resharding: when a shard is added, copy the ~1/(N+1) of users whose ring position moved (dual-write or a brief per-user write freeze), then flip the ring.
- A scheduled `resumePendingSagas()` (a `cross_shard_recovery` row already exists in `job_locks`).
