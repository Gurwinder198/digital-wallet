# Performance notes (Milestones 4 and 5, pagination bonus)

Produced by `npm run perf:explain` (`scripts/explain-checks.ts`) and `npm run perf:fraud` (`scripts/fraud-timing.ts`).

**Data:** 1,000 users, 2,000 wallets and 500,000 seeded transfers (**1,000,000 ledger entries**), plus one merchant wallet with 120,000 top-ups for the deep-pagination test. In total: 1,240,000 entries, 620,000 transfers.

**Machine:** a 2-vCPU cloud container running PostgreSQL 16 with `fsync=off`. Absolute numbers are optimistic compared with production hardware, especially for writes. The comparisons between plans are what matter.

## 1. Reconciliation checks on 1M+ ledger entries

| Check | Plan (essentials) | Time | Full scan OK? |
|---|---|---|---|
| `ledger_balanced` (Σ debits = Σ credits) | Parallel Seq Scan + aggregate | **130 ms** | **Yes.** It has to read every entry by definition; no index can make "sum everything" cheaper. |
| `transfer_balanced` (GROUP BY transfer HAVING debits ≠ credits or ≠ amount) | Merge Join of `transfers_pkey` with `ledger_entries_transfer_idx`, GroupAggregate | **1.39 s** | **Yes.** Every transfer must be checked. The planner uses the `transfer_id` index only because it delivers rows pre-sorted for the merge; a hash join over two seq scans would also be fine at night. That index exists for the COMMIT-time balance check anyway. |
| `stored_balance_matches` (stored vs computed per wallet) | Parallel Seq Scan + HashAggregate by account, merged with `accounts_pkey` | **183 ms** | **Yes.** It must recompute every wallet's balance from every entry. |
| `no_overdraft` (computed balance < 0) | same shape as above | **178 ms** | **Yes**, same reason. |
| `transfer_without_entries` (anti-join) | Parallel Hash Anti Join over two seq scans | **352 ms** | **Yes.** At night a hash anti-join over both tables beats 620k index probes. |
| `entry_without_transfer` (anti-join) | Parallel Hash Anti Join | **358 ms** | **Yes.** Only possible if someone bypassed the FK, so it is a full sweep by nature. |
| `unposted_transfer_with_entries` (held/rejected transfers that have lines) | Seq Scan on `transfers` filtered to held/rejected, then **Index Only Scan on `ledger_entries_transfer_idx`** per row | **54 ms** | **Needs the index.** The held/rejected set is tiny; without the `transfer_id` index each one would cost a scan of 1.24M entries. |

**Whole run: well under 3 seconds for 1.24M entries**, inside one REPEATABLE READ snapshot. Every check reads everything, so they are naturally full-scan, set-based queries, and that is the right trade-off for a once-a-night job. The only index the job relies on is `ledger_entries (transfer_id)`, and it is already paid for by the deferred double-entry constraint that runs at every COMMIT.

Scaling note: at 100× this volume (around 100M entries) the same plans still work but take minutes. The next step would be incremental reconciliation: check only transfers since the last clean run, plus a per-account running checkpoint (`balance_as_of_entry_id`), so the nightly work is proportional to the day's traffic, not to all of history.

<details><summary>Plans (EXPLAIN ANALYZE, COSTS OFF)</summary>

### transfer_balanced
```
```
GroupAggregate (actual time=1385.317..1385.319 rows=0 loops=1)
  Group Key: t.id
  Filter: ((COALESCE(sum(e.amount) FILTER (WHERE (e.direction = 'debit'::text)), '0'::numeric) <> COALESCE(sum(e.amount) FILTER (WHERE (e.direction = 'credit'::text)), '0'::numeric)) OR (COALESCE(sum(e.amount) FILTER (WHERE (e.direction = 'debit'::text)), '0'::numeric) <> (t.amount)::numeric))
  Rows Removed by Filter: 620000
  ->  Merge Join (actual time=7.696..990.639 rows=1240000 loops=1)
        Merge Cond: (t.id = e.transfer_id)
        ->  Index Scan using transfers_pkey on transfers t (actual time=0.009..112.486 rows=620000 loops=1)
        ->  Index Scan using ledger_entries_transfer_idx on ledger_entries e (actual time=0.021..571.511 rows=1240000 loops=1)
Planning Time: 0.336 ms
Execution Time: 1386.326 ms
```
```

### stored_balance_matches
```
```
Merge Left Join (actual time=181.133..183.089 rows=0 loops=1)
  Merge Cond: (a.id = ledger_entries.account_id)
  Filter: ((a.balance)::numeric IS DISTINCT FROM COALESCE((sum(CASE WHEN (ledger_entries.direction = 'credit'::text) THEN ledger_entries.amount ELSE (- ledger_entries.amount) END)), '0'::numeric))
  Rows Removed by Filter: 2001
  ->  Index Scan using accounts_pkey on accounts a (actual time=0.022..1.346 rows=2001 loops=1)
        Filter: (kind = 'user_wallet'::text)
        Rows Removed by Filter: 4
  ->  Materialize (actual time=173.019..181.014 rows=2002 loops=1)
        ->  Finalize GroupAggregate (actual time=173.016..180.637 rows=2002 loops=1)
              Group Key: ledger_entries.account_id
              ->  Gather Merge (actual time=173.004..178.731 rows=6006 loops=1)
                    Workers Planned: 2
                    Workers Launched: 2
                    ->  Sort (actual time=151.599..151.737 rows=2002 loops=3)
                          Sort Key: ledger_entries.account_id
                          Sort Method: quicksort  Memory: 174kB
                          ->  Partial HashAggregate (actual time=150.754..151.176 rows=2002 loops=3)
                                Group Key: ledger_entries.account_id
                                Batches: 1  Memory Usage: 625kB
                                ->  Parallel Seq Scan on ledger_entries (actual time=0.010..59.810 rows=413333 loops=3)
Planning Time: 0.300 ms
Execution Time: 183.151 ms
```
```

### unposted_transfer_with_entries
```
```
GroupAggregate (actual time=49.791..53.784 rows=0 loops=1)
  Group Key: t.id
  ->  Sort (actual time=49.789..53.782 rows=0 loops=1)
        Sort Key: t.id
        Sort Method: quicksort  Memory: 25kB
        ->  Nested Loop (actual time=49.778..53.770 rows=0 loops=1)
              ->  Gather (actual time=49.777..53.768 rows=0 loops=1)
                    Workers Planned: 2
                    Workers Launched: 2
                    ->  Parallel Seq Scan on transfers t (actual time=28.847..28.848 rows=0 loops=3)
                          Filter: (status = ANY ('{held,rejected}'::text[]))
                          Rows Removed by Filter: 206667
              ->  Index Only Scan using ledger_entries_transfer_idx on ledger_entries e (never executed)
                    Index Cond: (transfer_id = t.id)
                    Heap Fetches: 0
Planning Time: 0.319 ms
Execution Time: 53.818 ms
```
```

### ledger_balanced
```
```
Finalize Aggregate (actual time=129.246..129.630 rows=1 loops=1)
  ->  Gather (actual time=125.378..129.606 rows=3 loops=1)
        Workers Planned: 2
        Workers Launched: 2
        ->  Partial Aggregate (actual time=107.746..107.747 rows=1 loops=3)
              ->  Parallel Seq Scan on ledger_entries (actual time=0.010..52.328 rows=413333 loops=3)
Planning Time: 0.083 ms
Execution Time: 129.660 ms
```
```
</details>

## 2. Statement pagination: OFFSET vs cursor (wallet with 120,000 entries)

| Page | Plan | Time |
|---|---|---|
| `LIMIT 20 OFFSET 0` | Index Scan on `ledger_entries_account_created_idx`, stops after 20 rows | **0.05 ms** |
| `LIMIT 20 OFFSET 100000` | Bitmap Index Scan (120,000 rows) → Bitmap Heap Scan → **Sort 100,020 rows** → discard 100,000 | **62 ms** |
| cursor: `AND (created_at, id) < ($t, $id) LIMIT 20` | Index Scan with the row comparison as an **Index Cond**, stops after 20 rows | **0.09 ms** |

**Why OFFSET gets slow:** `OFFSET n` does not skip anything. PostgreSQL must produce the first `n + 20` rows in order and then throw `n` away, so page *k* costs O(k × page size) and the last pages of a long history are the slowest. Here the planner even judged that reading 100,020 rows in index order was more expensive than fetching all 120,000 and sorting them. At page 5,000 that is ~1,200× slower than page 1, for 20 rows of output.

**Cursor (keyset) pagination** turns "skip 100,000" into "start right after this `(created_at, id)`". The composite index is already ordered by `(account_id, created_at DESC, id DESC)`, so the row comparison becomes an index range condition and every page costs the same ~0.1 ms, however deep. The `id` tie-break matters: many entries share a `created_at` (all lines of one transfer do), and without it a cursor would skip or repeat rows. The API returns `created_at` with microsecond precision so the cursor round-trips exactly.

The API supports both: `GET /wallets/:id/statement?limit=20&offset=…` (what the brief asks for) and `?paginate=cursor` / `?cursor=…` (the bonus). `tests/fraud.test.ts` checks that both return the same entries in the same order.

<details><summary>Plans</summary>

### OFFSET 100000
```
```
Limit (actual time=61.554..61.559 rows=20 loops=1)
  ->  Sort (actual time=48.199..57.590 rows=100020 loops=1)
        Sort Key: created_at DESC, id DESC
        Sort Method: external merge  Disk: 6816kB
        ->  Bitmap Heap Scan on ledger_entries e (actual time=6.623..21.158 rows=120000 loops=1)
              Recheck Cond: (account_id = '2005'::bigint)
              Heap Blocks: exact=1238
              ->  Bitmap Index Scan on ledger_entries_account_created_idx (actual time=6.466..6.466 rows=120000 loops=1)
                    Index Cond: (account_id = '2005'::bigint)
Planning Time: 0.050 ms
Execution Time: 62.296 ms
```
```

### cursor
```
```
Limit (actual time=0.029..0.036 rows=20 loops=1)
  ->  Index Scan using ledger_entries_account_created_idx on ledger_entries e (actual time=0.027..0.032 rows=20 loops=1)
        Index Cond: ((account_id = '2005'::bigint) AND (ROW(created_at, id) < ROW('2026-06-09 17:02:00.457+05:30'::timestamp with time zone, '1140001'::bigint)))
Planning Time: 0.182 ms
Execution Time: 0.092 ms
```
```
</details>

## 3. Fraud rules: index per rule, and time added to a transfer

| Rule | Action | Query | Index that keeps it fast | Measured (busiest wallet, 1.24M entries) |
|---|---|---|---|---|
| `large_amount` | hold | none; compares the request | n/a | 0 |
| `large_topup` | flag | none | n/a | 0 |
| `new_wallet_large` | flag | none; uses `created_at` of the already-locked wallet row | n/a | 0 |
| `daily_outflow_limit` | hold | `sum(amount)` of the wallet's outgoing transfers in the last 24 h | `transfers_from_created_idx (from_account_id, created_at)`: range scan of one wallet's last day | 0.034 ms |
| `velocity` | flag | `count(*)` of outgoing transfers in the last 60 s | same index | 0.018 ms |
| `new_payee_large` | flag | has this wallet ever completed a transfer to this payee? `LIMIT 1` | `transfers_payee_pair_idx (from_account_id, to_account_id) WHERE status='completed'`: index-only probe | 0.039 ms |

End to end, a whole transfer transaction (lock, rules, insert, entries, deferred double-entry check, commit), measured over 380 sequential transfers:

```
all rules enabled      {"median":"2.292","p95":"5.939","mean":"2.901"} ms (n=380, after 20 warm-up)
all rules disabled     {"median":"1.613","p95":"3.163","mean":"1.846"} ms (n=380, after 20 warm-up)
```

**The rules add about 0.7 ms at the median** (≈ 2.3 ms vs 1.6 ms), roughly a round trip per rule query plus loading the rules. Without the two `transfers` indexes, `daily_outflow_limit` and `velocity` would scan the sender's entire history, and `new_payee_large` would too. Their cost would then grow with account age, and they would run while holding the wallet's row lock, which makes every concurrent payment out of that wallet wait longer.

All rule queries run **after** the wallet row is locked. Because every transfer out of a wallet serialises on that lock, two parallel transfers cannot both see "9 transfers in the last minute" and both slip under the velocity limit.

## 4. The cost of indexes on writes

Inserting 200,000 ledger lines into a copy of `ledger_entries`:

- primary key + 0 secondary index(es): 206 ms
- primary key + 1 secondary index(es): 449 ms
- primary key + 2 secondary index(es): 755 ms

Each secondary index adds roughly 250–300 ms per 200k rows here: with both, a bulk insert is **3.7× slower** than with the primary key alone. On the live path the same cost shows up as extra time per transfer, and as more WAL and buffer churn. That is why `ledger_entries` has exactly the two secondary indexes its real queries need, and nothing on `direction`, `amount` or `created_at` alone.

The double-entry constraint trigger is the other write cost. Seeding 100,000 transfers took 12.4 s with the deferred balance triggers and 7.3 s with them disabled, so they account for about 40% of bulk-load time. It is a deliberate trade-off: on the API path (one transfer per transaction) it is a couple of index lookups per line, and it makes an unbalanced transfer impossible to commit. A one-off historical import could disable them and rely on the reconciliation job afterwards.
