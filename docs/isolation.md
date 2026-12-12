# Isolation levels, seen for yourself (Milestone 2)

Two real PostgreSQL sessions, **A** and **B**, against the wallet schema. Wallets `101` (Main) and `102` (Savings) belong to user 1 and start at `50000` paise each before every case.

The transcripts below are real output from `npm run lab:isolation` (`scripts/isolation-lab.ts`). The script opens two connections and interleaves their statements exactly as you would in two `psql` windows. To do it by hand, open `psql` twice (`docker compose exec db psql -U postgres -d wallet`), create the two wallets, and type the statements in the order shown.

Recorded on PostgreSQL 16.15 (the project requires 15+).

## Case 1: READ COMMITTED (the PostgreSQL default)

```
A=> BEGIN ISOLATION LEVEL READ COMMITTED;
BEGIN

A=> SELECT balance FROM accounts WHERE id = 101;
 balance 
---------
   50000 
(1 row)

B=> UPDATE accounts SET balance = balance - 10000 WHERE id = 101;  -- autocommit
UPDATE 1

A=> SELECT balance FROM accounts WHERE id = 101;
 balance 
---------
   40000 
(1 row)

A=> COMMIT;
COMMIT
```

**Does A see a different value?** Yes. Each statement in READ COMMITTED takes a fresh snapshot, so A's second read sees B's committed update (`50000` → `40000`) in the middle of A's transaction. That is a *non-repeatable read*. Any "read balance, check, write" logic that relies on the first read is working with stale data.

## Case 2: REPEATABLE READ

```
A=> BEGIN ISOLATION LEVEL REPEATABLE READ;
BEGIN

A=> SELECT balance FROM accounts WHERE id = 101;
 balance 
---------
   50000 
(1 row)

B=> UPDATE accounts SET balance = balance - 10000 WHERE id = 101;  -- autocommit
UPDATE 1

A=> SELECT balance FROM accounts WHERE id = 101;
 balance 
---------
   50000 
(1 row)

A=> UPDATE accounts SET balance = balance - 5000 WHERE id = 101;
ERROR:  could not serialize access due to concurrent update
        (SQLSTATE 40001)

A=> ROLLBACK;
ROLLBACK

B=> SELECT balance FROM accounts WHERE id = 101;
 balance 
---------
   40000 
(1 row)
```

**What does A see now?** The same `50000` both times. The snapshot is taken at A's first statement and kept for the whole transaction, even though B has committed `40000`. If A then tries to **write** that row, PostgreSQL refuses with `could not serialize access due to concurrent update` (SQLSTATE `40001`): A's snapshot is stale for a row someone else changed. Under REPEATABLE READ the application must be ready to retry.

## Case 3: SERIALIZABLE, two sessions read a balance and write based on it

### 3a. Same row

```
A=> BEGIN ISOLATION LEVEL SERIALIZABLE;
BEGIN

B=> BEGIN ISOLATION LEVEL SERIALIZABLE;
BEGIN

A=> SELECT balance FROM accounts WHERE id = 101;
 balance 
---------
   50000 
(1 row)

B=> SELECT balance FROM accounts WHERE id = 101;
 balance 
---------
   50000 
(1 row)

A=> UPDATE accounts SET balance = 50000 - 40000 WHERE id = 101;  -- app computed 50000 - 40000
UPDATE 1

A=> COMMIT;
COMMIT

B=> UPDATE accounts SET balance = 50000 - 30000 WHERE id = 101;  -- app computed 50000 - 30000
ERROR:  could not serialize access due to concurrent update
        (SQLSTATE 40001)

B=> ROLLBACK;
ROLLBACK

A=> SELECT balance FROM accounts WHERE id = 101;
 balance 
---------
   10000 
(1 row)
```

**What happens to one of them?** The second writer fails with `ERROR: could not serialize access due to concurrent update` (SQLSTATE `40001`). Without this, B would have written `20000` over A's `10000`: a **lost update**, and ₹400 + ₹300 withdrawn from a ₹500 wallet. (REPEATABLE READ gives the same error for this same-row case.)

### 3b. Different rows: write skew, where only SERIALIZABLE helps

Rule: Main + Savings must stay ≥ `40000`. Each session checks the total and then withdraws `35000` from a *different* wallet. Neither write touches the other's row, so row-level conflict detection sees nothing.

```
-- First under REPEATABLE READ: both commit and the rule is broken.

A=> BEGIN ISOLATION LEVEL REPEATABLE READ;
BEGIN

B=> BEGIN ISOLATION LEVEL REPEATABLE READ;
BEGIN

A=> SELECT sum(balance) AS total FROM accounts WHERE user_id = 1;
 total  
--------
 100000 
(1 row)

B=> SELECT sum(balance) AS total FROM accounts WHERE user_id = 1;
 total  
--------
 100000 
(1 row)

A=> UPDATE accounts SET balance = balance - 35000 WHERE id = 101;  -- 100000 - 35000 >= 40000, OK
UPDATE 1

B=> UPDATE accounts SET balance = balance - 35000 WHERE id = 102;  -- 100000 - 35000 >= 40000, OK
UPDATE 1

A=> COMMIT;
COMMIT

B=> COMMIT;
COMMIT

A=> SELECT sum(balance) AS total FROM accounts WHERE user_id = 1;  -- 30000: rule broken
 total 
-------
 30000 
(1 row)

-- Same steps under SERIALIZABLE:

A=> BEGIN ISOLATION LEVEL SERIALIZABLE;
BEGIN

B=> BEGIN ISOLATION LEVEL SERIALIZABLE;
BEGIN

A=> SELECT sum(balance) AS total FROM accounts WHERE user_id = 1;
 total  
--------
 100000 
(1 row)

B=> SELECT sum(balance) AS total FROM accounts WHERE user_id = 1;
 total  
--------
 100000 
(1 row)

A=> UPDATE accounts SET balance = balance - 35000 WHERE id = 101;
UPDATE 1

B=> UPDATE accounts SET balance = balance - 35000 WHERE id = 102;
UPDATE 1

A=> COMMIT;
COMMIT

B=> COMMIT;
ERROR:  could not serialize access due to read/write dependencies among transactions
        (SQLSTATE 40001)

A=> SELECT sum(balance) AS total FROM accounts WHERE user_id = 1;  -- 65000: rule kept
 total 
-------
 65000 
(1 row)
```

Under REPEATABLE READ both commit and the rule is broken (total `30000`). Under SERIALIZABLE, PostgreSQL's SSI tracks the read/write dependency and fails the second commit with `could not serialize access due to read/write dependencies among transactions` (SQLSTATE `40001`).

## Case 4: REPEATABLE READ with a join

```
A=> BEGIN ISOLATION LEVEL REPEATABLE READ;
BEGIN

A=> SELECT a.id, a.balance, u.name FROM accounts a JOIN users u ON u.id = a.user_id WHERE a.user_id = 1 ORDER BY a.id;
 id  | balance |   name   
-----+---------+----------
 101 |   50000 | Asha Rao 
 102 |   50000 | Asha Rao 
(2 rows)

B=> BEGIN;
BEGIN

B=> UPDATE accounts SET balance = balance + 7000 WHERE id = 102;
UPDATE 1

B=> UPDATE users SET name = 'Asha R. Menon' WHERE id = 1;
UPDATE 1

B=> INSERT INTO accounts (id, kind, user_id, name, balance) VALUES (103, 'user_wallet', 1, 'Travel', 1);
INSERT 0 1

B=> COMMIT;
COMMIT

A=> SELECT a.id, a.balance, u.name FROM accounts a JOIN users u ON u.id = a.user_id WHERE a.user_id = 1 ORDER BY a.id;
 id  | balance |   name   
-----+---------+----------
 101 |   50000 | Asha Rao 
 102 |   50000 | Asha Rao 
(2 rows)

A=> COMMIT;
COMMIT

A=> SELECT a.id, a.balance, u.name FROM accounts a JOIN users u ON u.id = a.user_id WHERE a.user_id = 1 ORDER BY a.id;
 id  | balance |     name      
-----+---------+---------------
 101 |   50000 | Asha R. Menon 
 102 |   57000 | Asha R. Menon 
 103 |       1 | Asha R. Menon 
(3 rows)
```

**Does the guarantee still hold?** Yes. The snapshot belongs to the **transaction**, not to a table or a statement, so every table in the join is read as of the same moment: B's balance change (`102` → `57000`), B's name change, and B's newly inserted wallet `103` are all invisible to A until A's transaction ends. PostgreSQL's REPEATABLE READ also prevents phantoms (the new row `103`), which the SQL standard does not require at this level.

---

# Step 2: break it first

`scripts/naive-stampede.ts` (`npm run lab:naive-stampede`) fires 100 parallel ₹10 transfers out of a ₹500 wallet using a deliberately naive transfer: read the balance with no lock, check it in code, then write. Real output:

```
=== naive, absolute write (SET balance = <app value>) ===
transfers reported successful : 100   (correct answer: 50)
rejected as insufficient      : 0
failed with a database error  : 0
sender stored balance         : 49000 paise
sender balance from ledger    : -50000 paise
receiver stored balance       : 100000 paise
money created out of nothing  : 99000 paise

=== naive, relative write (SET balance = balance - amount) ===
transfers reported successful : 50   (correct answer: 50)
rejected as insufficient      : 0
failed with a database error  : 50  -> new row for relation "accounts" violates check constraint "accounts_balance_ck"
sender stored balance         : 0 paise
sender balance from ledger    : 0 paise
receiver stored balance       : 50000 paise
money created out of nothing  : 0 paise

=== fixed: SELECT ... FOR UPDATE in ascending id order (src/services/transfers.ts) ===
transfers reported successful : 50   (correct answer: 50)
rejected as insufficient      : 50
failed with a database error  : 0
sender stored balance         : 0 paise
sender balance from ledger    : 0 paise
receiver stored balance       : 50000 paise
money created out of nothing  : 0 paise

=== reconciliation over the lab database: failed, 2 problem(s) ===
  stored_balance_matches account 5 expected=-50000 actual=49000
  no_overdraft account 5 expected=0 actual=-50000
```

What happened:

- **Absolute write** (`SET balance = <value the app computed>`): all 100 requests read `50000`, all passed the check, and each wrote `50000 - 1000`. The stored balance says `49000`, the ledger says `-50000`, and the receiver got ₹1,000. **₹990 was created out of nothing**, with zero errors reported. This is the lost update from case 3a, 99 times over.
- **Relative write** (`SET balance = balance - 1000`): no update is lost, but the check in code was still stale, so 50 requests tried to overdraw. Only `CHECK (balance >= 0)` stopped them, as 50 constraint-violation errors (HTTP 500s to the client) instead of clean `INSUFFICIENT_FUNDS` answers. The database saved the money; the application logic was still wrong.
- The nightly reconciliation finds the damage left by the first run (stored balance ≠ ledger, and a negative computed balance).

# Step 3: fix it with row locks

`src/services/transfers.ts`, inside one `BEGIN ISOLATION LEVEL READ COMMITTED … COMMIT`:

1. `SELECT … FROM accounts WHERE id = $1 FOR UPDATE` for each user wallet involved, one statement per row, **in ascending account id order**. Two transfers A→B and B→A both lock `min(A,B)` first, so neither can hold one lock while waiting for the other. The test `200 concurrent A->B and B->A transfers` passes with no deadlock.
2. Re-read the balance from the locked row and reject with `INSUFFICIENT_FUNDS` if it is too low. Nobody else can change that row until we commit.
3. Run the fraud rules (still under the lock), insert the transfer and its balanced ledger entries, and update the stored balances with relative updates.
4. `COMMIT`. Any error before that rolls everything back, including the idempotency key's work (see Milestone 3).

The last block of the Step 2 output is this code under the same stampede: exactly 50 succeed, 50 get `INSUFFICIENT_FUNDS`, no database errors, and the balances are right. `tests/stampede.test.ts` repeats it 20 times in a row through the HTTP API, and checks that the wallet's running balance never dips below zero.

Which isolation level the transfer runs at, and why it is not SERIALIZABLE, is answered in the README.
