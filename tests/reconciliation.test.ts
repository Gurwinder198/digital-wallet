/**
 * Milestone 4 acceptance test: seed 10,000 transfers, corrupt three things directly in the
 * database, and the job must report exactly those three corruptions and nothing else.
 */
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runReconciliation } from '../src/jobs/reconciliation.js';
import { seedBulk } from '../src/seedData.js';
import { createUser, freshDatabase, makeApp, post, topup } from './helpers.js';

let pool: pg.Pool;
let app: FastifyInstance;

beforeAll(async () => {
  ({ pool } = await freshDatabase('reconciliation'));
  app = makeApp(pool);
  const seeded = await seedBulk(pool, { users: 200, walletsPerUser: 2, transfers: 10_000 });
  expect(seeded.transfers).toBe(10_000);
  expect(seeded.entries).toBe(20_000);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

/**
 * Runs SQL as the superuser with session_replication_role = replica, which switches off
 * ordinary triggers (our append-only and double-entry guards). This is the "someone edited
 * the database by hand" scenario the nightly job exists to catch.
 */
async function corrupt(sql: string, params: unknown[] = []): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query(`SET session_replication_role = replica`);
    await c.query(sql, params);
  } finally {
    await c.query(`SET session_replication_role = origin`);
    c.release();
  }
}

describe('nightly reconciliation', () => {
  it('passes on a clean ledger of 10,000 transfers', async () => {
    const r = await runReconciliation(pool, 'test');
    expect(r.status).toBe('passed');
    expect(r.problems).toEqual([]);
    expect(r.checksRun).toBe(5);
    const run = (await pool.query(`SELECT * FROM reconciliation_runs WHERE id = $1`, [r.runId])).rows[0];
    expect(run).toMatchObject({ status: 'passed', problems_found: 0, transfers_checked: 10_000, entries_checked: 20_000 });
  });

  it('only one run at a time: a second concurrent run exits with JOB_ALREADY_RUNNING', async () => {
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM job_locks WHERE job_name = 'reconciliation' FOR UPDATE`);
      await expect(runReconciliation(pool, 'test')).rejects.toMatchObject({ code: 'JOB_ALREADY_RUNNING' });
      const viaApi = await post(app, '/admin/reconciliation/run', {}, { admin: true });
      expect(viaApi.status).toBe(409);
      expect(viaApi.body.code).toBe('JOB_ALREADY_RUNNING');
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });

  it('stays consistent while transfers keep committing during the run', async () => {
    const a = await createUser(app);
    const b = await createUser(app);
    await topup(app, a.userId, a.walletId, 1_000_000);
    const traffic = Promise.all(
      Array.from({ length: 150 }, () =>
        post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 100 }, { userId: a.userId }),
      ),
    );
    const runs = await Promise.all([runReconciliation(pool, 'test'), traffic.then(() => runReconciliation(pool, 'test'))]);
    expect(runs.map((r) => r.status)).toEqual(['passed', 'passed']);
  });

  it('reports exactly the three corruptions and nothing else', async () => {
    // Pick targets from the seeded history.
    const t1 = (
      await pool.query(
        `SELECT t.id, e.id AS entry_id, e.amount FROM transfers t
           JOIN ledger_entries e ON e.transfer_id = t.id AND e.direction = 'debit'
          WHERE t.type = 'topup' ORDER BY t.id LIMIT 1`,
      )
    ).rows[0];
    // A p2p credit whose receiving wallet keeps a positive computed balance without it.
    const t2 = (
      await pool.query(
        `SELECT t.id, e.id AS entry_id, e.account_id AS wallet_id, e.amount FROM transfers t
           JOIN ledger_entries e ON e.transfer_id = t.id AND e.direction = 'credit'
           JOIN accounts a ON a.id = e.account_id
          WHERE t.type = 'p2p' AND a.balance > e.amount
          ORDER BY t.id DESC LIMIT 1`,
      )
    ).rows[0];
    const w3 = (
      await pool.query(`SELECT id, balance FROM accounts WHERE kind = 'user_wallet' AND id <> $1 ORDER BY id LIMIT 1 OFFSET 7`, [t2.wallet_id])
    ).rows[0];

    // 1. Change one entry's amount (the cash-in side of a top-up).
    await corrupt(`UPDATE ledger_entries SET amount = amount + 12345 WHERE id = $1`, [t1.entry_id]);
    // 2. Delete one credit.
    await corrupt(`DELETE FROM ledger_entries WHERE id = $1`, [t2.entry_id]);
    // 3. Change one stored balance.
    await corrupt(`UPDATE accounts SET balance = balance + 777 WHERE id = $1`, [w3.id]);

    const r = await runReconciliation(pool, 'test');
    expect(r.status).toBe('failed');

    const found = r.problems.map((p) => `${p.check_name}:${p.entity_type}:${p.entity_id ?? '-'}`).sort();
    expect(found).toEqual(
      [
        // Corruption 1 -> that transfer no longer balances (and therefore neither does the ledger total).
        `transfer_balanced:transfer:${t1.id}`,
        // Corruption 2 -> that transfer no longer balances, and the receiving wallet's stored
        // balance no longer matches its entries.
        `transfer_balanced:transfer:${t2.id}`,
        `stored_balance_matches:account:${t2.wallet_id}`,
        // Corruption 3 -> that wallet's stored balance is wrong.
        `stored_balance_matches:account:${w3.id}`,
        // The ledger-wide total is off by exactly corruption 1 + corruption 2.
        `ledger_balanced:ledger:-`,
      ].sort(),
    );

    const byKey = Object.fromEntries(r.problems.map((p) => [`${p.check_name}:${p.entity_id ?? '-'}`, p]));
    expect(byKey[`transfer_balanced:${t1.id}`]).toMatchObject({ expected: t1.amount + 12345, actual: t1.amount });
    expect(byKey[`transfer_balanced:${t2.id}`]).toMatchObject({ expected: t2.amount, actual: 0 });
    expect(byKey[`stored_balance_matches:${w3.id}`]).toMatchObject({ expected: w3.balance, actual: w3.balance + 777 });
    expect(byKey['ledger_balanced:-'].details).toMatchObject({ difference: 12345 + t2.amount });

    // Every problem is about one of the three corrupted things: no false positives.
    const corruptedTransfers = new Set([t1.id, t2.id]);
    const corruptedAccounts = new Set([t2.wallet_id, w3.id]);
    for (const p of r.problems) {
      if (p.entity_type === 'transfer') expect(corruptedTransfers.has(p.entity_id!)).toBe(true);
      if (p.entity_type === 'account') expect(corruptedAccounts.has(p.entity_id!)).toBe(true);
    }

    // Saved: one run row, one row per problem. The job fixed nothing.
    const saved = await pool.query(`SELECT count(*)::int AS n FROM reconciliation_problems WHERE run_id = $1`, [r.runId]);
    expect(saved.rows[0].n).toBe(5);
    const stillCorrupt = (await pool.query(`SELECT balance FROM accounts WHERE id = $1`, [w3.id])).rows[0].balance;
    expect(stillCorrupt).toBe(w3.balance + 777);

    const viaApi = await post(app, '/admin/reconciliation/run', {}, { admin: true, key: randomUUID() });
    expect(viaApi.status).toBe(200);
    expect(viaApi.body.problems_found).toBe(5);
  });

  it('detects orphans: a completed transfer with no entries', async () => {
    const before = await runReconciliation(pool, 'test');
    const victim = (await pool.query(`SELECT id FROM transfers WHERE type = 'p2p' ORDER BY id LIMIT 1 OFFSET 100`)).rows[0];
    await corrupt(`DELETE FROM ledger_entries WHERE transfer_id = $1`, [victim.id]);
    const after = await runReconciliation(pool, 'test');
    const newOnes = after.problems
      .map((p) => `${p.check_name}:${p.entity_id}`)
      .filter((k) => !before.problems.some((p) => `${p.check_name}:${p.entity_id}` === k));
    expect(newOnes).toContain(`transfer_without_entries:${victim.id}`);
  });
});
