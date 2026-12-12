/**
 * Milestone 2, step 2: break it first.
 *
 * A deliberately naive transfer: read the balance, check it in application code, then
 * write. No row lock. 100 parallel Rs 10 transfers out of a Rs 500 wallet, twice:
 *
 *   naive-absolute: UPDATE ... SET balance = <value computed in the app>  -> lost updates
 *   naive-relative: UPDATE ... SET balance = balance - amount             -> overdraft attempts
 *
 * Then the real service (SELECT ... FOR UPDATE) on the same setup, for comparison.
 *
 *   DATABASE_ADMIN_URL=postgres://postgres:postgres@localhost:5432/postgres npm run lab:naive-stampede
 */
import pg from 'pg';
import { createPool, inTransaction, setActor } from '../src/db.js';
import { runReconciliation } from '../src/jobs/reconciliation.js';
import { migrate } from '../src/migrate.js';
import { createTransfer } from '../src/services/transfers.js';

const ADMIN_URL = process.env.DATABASE_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
const DB = 'wallet_naive_lab';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function dbUrl(): string {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${DB}`;
  return u.toString();
}

async function makeWallets(pool: pg.Pool, label: string): Promise<{ from: number; to: number }> {
  const u = await pool.query(
    `INSERT INTO users (name, email, phone) VALUES ($1, $2, $3) RETURNING id`,
    [label, `${label}-${Date.now()}@lab.example`, `+9190${String(Date.now()).slice(-10)}`],
  );
  const w = await pool.query(
    `INSERT INTO accounts (kind, user_id, name, balance) VALUES ('user_wallet', $1, 'Main', 0), ('user_wallet', $1, 'Other', 0) RETURNING id`,
    [u.rows[0].id],
  );
  const [from, to] = w.rows.map((r) => r.id);
  await inTransaction(pool, 'READ COMMITTED', async (tx) => {
    await setActor(tx, 'lab');
    await createTransfer(tx, { type: 'topup', toWalletId: from, amount: 50_000, actorUserId: null });
  });
  return { from, to };
}

/** THE BROKEN VERSION. Do not copy. */
async function naiveTransfer(pool: pg.Pool, from: number, to: number, amount: number, mode: 'absolute' | 'relative'): Promise<'ok' | 'insufficient'> {
  // 1. Read the balance. No lock, so 100 requests can all read 50000.
  const { rows } = await pool.query(`SELECT balance FROM accounts WHERE id = $1`, [from]);
  const balance: number = rows[0].balance;
  // 2. Check it in code.
  if (balance < amount) return 'insufficient';
  await sleep(Math.random() * 5); // a little real-world latency between check and write
  // 3. Write.
  await inTransaction(pool, 'READ COMMITTED', async (tx) => {
    await setActor(tx, 'naive');
    if (mode === 'absolute') {
      await tx.query(`UPDATE accounts SET balance = $2 WHERE id = $1`, [from, balance - amount]);
    } else {
      await tx.query(`UPDATE accounts SET balance = balance - $2 WHERE id = $1`, [from, amount]);
    }
    await tx.query(`UPDATE accounts SET balance = balance + $2 WHERE id = $1`, [to, amount]);
    const t = await tx.query(
      `INSERT INTO transfers (type, status, amount, from_account_id, to_account_id) VALUES ('p2p', 'completed', $1, $2, $3) RETURNING id`,
      [amount, from, to],
    );
    await tx.query(
      `INSERT INTO ledger_entries (transfer_id, account_id, direction, amount) VALUES ($1, $2, 'debit', $4), ($1, $3, 'credit', $4)`,
      [t.rows[0].id, from, to, amount],
    );
  });
  return 'ok';
}

async function report(pool: pg.Pool, title: string, from: number, to: number, results: PromiseSettledResult<string>[]) {
  const ok = results.filter((r) => r.status === 'fulfilled' && r.value === 'ok').length;
  const insufficient = results.filter((r) => r.status === 'fulfilled' && r.value === 'insufficient').length;
  const errors = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
  const stored = (await pool.query(`SELECT id, balance FROM accounts WHERE id = ANY ($1::bigint[]) ORDER BY id`, [[from, to]])).rows;
  const computed = (
    await pool.query(
      `SELECT account_id, sum(CASE WHEN direction = 'credit' THEN amount ELSE -amount END)::bigint AS computed
         FROM ledger_entries WHERE account_id = ANY ($1::bigint[]) GROUP BY account_id ORDER BY account_id`,
      [[from, to]],
    )
  ).rows;
  const errorKinds = [...new Set(errors.map((e) => String(e.reason?.message ?? e.reason).replace(/\d+/g, 'N')))];
  console.log(`\n=== ${title} ===`);
  console.log(`transfers reported successful : ${ok}   (correct answer: 50)`);
  console.log(`rejected as insufficient      : ${insufficient}`);
  console.log(`failed with a database error  : ${errors.length}${errorKinds.length ? `  -> ${errorKinds.join(' | ')}` : ''}`);
  console.log(`sender stored balance         : ${stored[0].balance} paise`);
  console.log(`sender balance from ledger    : ${computed[0].computed} paise`);
  console.log(`receiver stored balance       : ${stored[1].balance} paise`);
  console.log(`money created out of nothing  : ${stored[0].balance + stored[1].balance - 50_000} paise`);
}

async function main() {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB}`);
  await admin.end();
  await migrate(dbUrl());
  const pool = createPool(dbUrl(), 50);

  // Fraud rules would flag the burst; switch them off so this lab isolates the race.
  await pool.query(`UPDATE risk_rules SET enabled = false`);

  {
    const { from, to } = await makeWallets(pool, 'naive-absolute');
    const results = await Promise.allSettled(Array.from({ length: 100 }, () => naiveTransfer(pool, from, to, 1_000, 'absolute')));
    await report(pool, 'naive, absolute write (SET balance = <app value>)', from, to, results);
  }
  {
    const { from, to } = await makeWallets(pool, 'naive-relative');
    const results = await Promise.allSettled(Array.from({ length: 100 }, () => naiveTransfer(pool, from, to, 1_000, 'relative')));
    await report(pool, 'naive, relative write (SET balance = balance - amount)', from, to, results);
  }
  {
    const { from, to } = await makeWallets(pool, 'locked');
    const results = await Promise.allSettled(
      Array.from({ length: 100 }, () =>
        inTransaction(pool, 'READ COMMITTED', async (tx) => {
          await setActor(tx, 'locked');
          await createTransfer(tx, { type: 'p2p', fromWalletId: from, toWalletId: to, amount: 1_000, actorUserId: null });
          return 'ok';
        }).catch((err) => (err.code === 'INSUFFICIENT_FUNDS' ? 'insufficient' : Promise.reject(err))),
      ),
    );
    await report(pool, 'fixed: SELECT ... FOR UPDATE in ascending id order (src/services/transfers.ts)', from, to, results);
  }

  const recon = await runReconciliation(pool, 'manual');
  console.log(`\n=== reconciliation over the lab database: ${recon.status}, ${recon.problems.length} problem(s) ===`);
  for (const p of recon.problems) console.log(`  ${p.check_name} ${p.entity_type} ${p.entity_id ?? ''} expected=${p.expected} actual=${p.actual}`);
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
