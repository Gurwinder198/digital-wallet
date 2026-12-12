/**
 * Milestone 2 acceptance test: the stampede.
 * Rs 500 in one wallet, 100 concurrent Rs 10 transfers out of it, 20 times in a row.
 */
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { balanceOf, createUser, freshDatabase, ledgerTotals, makeApp, post, topup } from './helpers.js';

let pool: pg.Pool;
let app: FastifyInstance;

beforeAll(async () => {
  ({ pool } = await freshDatabase('stampede', 40));
  app = makeApp(pool);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('stampede: Rs 500 wallet, 100 concurrent Rs 10 transfers', () => {
  for (let run = 1; run <= 20; run++) {
    it(`run ${run}/20: exactly 50 succeed, wallet ends at 0, books balance`, async () => {
      const sender = await createUser(app, `Sender ${run}`);
      const receiver = await createUser(app, `Receiver ${run}`);
      await topup(app, sender.userId, sender.walletId, 50_000); // Rs 500.00

      const results = await Promise.all(
        Array.from({ length: 100 }, () =>
          post(app, '/transfers', { from_wallet_id: sender.walletId, to_wallet_id: receiver.walletId, amount: 1_000 }, { userId: sender.userId }),
        ),
      );

      const ok = results.filter((r) => r.status === 201);
      const insufficient = results.filter((r) => r.status === 422 && r.body.code === 'INSUFFICIENT_FUNDS');
      expect(ok).toHaveLength(50);
      expect(insufficient).toHaveLength(50);
      expect(results.filter((r) => r.status >= 500)).toHaveLength(0);

      expect(await balanceOf(pool, sender.walletId)).toBe(0);
      expect(await balanceOf(pool, receiver.walletId)).toBe(50_000);

      // Never negative: replay the sender's ledger in commit order and check every running balance.
      const { rows } = await pool.query(
        `SELECT min(running)::bigint AS min_running, count(*)::int AS lines
           FROM (SELECT sum(CASE WHEN direction = 'credit' THEN amount ELSE -amount END) OVER (ORDER BY id) AS running
                   FROM ledger_entries WHERE account_id = $1) r`,
        [sender.walletId],
      );
      expect(rows[0].min_running).toBeGreaterThanOrEqual(0);
      expect(rows[0].lines).toBe(51); // 1 top-up credit + 50 debits
      const { rows: stored } = await pool.query(
        `SELECT min(balance_after)::bigint AS min_after FROM ledger_entries WHERE account_id = $1`,
        [sender.walletId],
      );
      expect(stored[0].min_after).toBe(0);

      const totals = await ledgerTotals(pool);
      expect(totals.debits).toBe(totals.credits);
    });
  }
});

describe('lock ordering', () => {
  it('200 concurrent A->B and B->A transfers finish with no deadlock and no lost money', async () => {
    const a = await createUser(app, 'Asha');
    const b = await createUser(app, 'Rahul');
    await topup(app, a.userId, a.walletId, 100_000);
    await topup(app, b.userId, b.walletId, 100_000);

    const results = await Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        i % 2 === 0
          ? post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 100 }, { userId: a.userId })
          : post(app, '/transfers', { from_wallet_id: b.walletId, to_wallet_id: a.walletId, amount: 100 }, { userId: b.userId }),
      ),
    );
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect((await balanceOf(pool, a.walletId)) + (await balanceOf(pool, b.walletId))).toBe(200_000);
    expect(await balanceOf(pool, a.walletId)).toBe(100_000); // 100 out, 100 in
  });
});

describe('the database protects itself', () => {
  it('rejects UPDATE, DELETE and TRUNCATE on ledger_entries', async () => {
    const u = await createUser(app);
    await topup(app, u.userId, u.walletId, 1_000);
    await expect(pool.query(`UPDATE ledger_entries SET amount = amount + 1 WHERE account_id = $1`, [u.walletId])).rejects.toThrow(/append-only/);
    await expect(pool.query(`DELETE FROM ledger_entries WHERE account_id = $1`, [u.walletId])).rejects.toThrow(/append-only/);
    await expect(pool.query(`TRUNCATE ledger_entries CASCADE`)).rejects.toThrow(/append-only/);
  });

  it('rejects a negative user-wallet balance', async () => {
    const u = await createUser(app);
    await expect(pool.query(`UPDATE accounts SET balance = -1 WHERE id = $1`, [u.walletId])).rejects.toThrow(/accounts_balance_ck/);
  });

  it('rejects a transfer whose entries do not balance, at COMMIT', async () => {
    const u = await createUser(app);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const t = await c.query(
        `INSERT INTO transfers (type, status, amount, from_account_id, to_account_id)
         VALUES ('topup', 'completed', 500, (SELECT id FROM accounts WHERE system_code = 'cash_in'), $1) RETURNING id`,
        [u.walletId],
      );
      await c.query(
        `INSERT INTO ledger_entries (transfer_id, account_id, direction, amount)
         VALUES ($1, (SELECT id FROM accounts WHERE system_code = 'cash_in'), 'debit', 500), ($1, $2, 'credit', 400)`,
        [t.rows[0].id, u.walletId],
      );
      await expect(c.query('COMMIT')).rejects.toThrow(/does not balance/);
    } finally {
      c.release();
    }
  });

  it('rejects a completed transfer with no entries', async () => {
    const u = await createUser(app);
    await expect(
      pool.query(
        `INSERT INTO transfers (type, status, amount, from_account_id, to_account_id)
         VALUES ('topup', 'completed', 500, (SELECT id FROM accounts WHERE system_code = 'cash_in'), $1)`,
        [u.walletId],
      ),
    ).rejects.toThrow(/has no ledger entries/);
  });

  it('rejects illegal status changes and edits to anything but status', async () => {
    const u = await createUser(app);
    const res = await topup(app, u.userId, u.walletId, 1_000);
    const id = res.transfer.id;
    await expect(pool.query(`UPDATE transfers SET status = 'held' WHERE id = $1`, [id])).rejects.toThrow(/illegal transfer status/);
    await expect(pool.query(`UPDATE transfers SET amount = 1 WHERE id = $1`, [id])).rejects.toThrow(/only the status/);
    await expect(pool.query(`DELETE FROM transfers WHERE id = $1`, [id])).rejects.toThrow(/append-only/);
  });

  it('rolls back the whole transfer when anything fails before COMMIT', async () => {
    const a = await createUser(app);
    const b = await createUser(app);
    await topup(app, a.userId, a.walletId, 1_000);
    await pool.query(`UPDATE accounts SET status = 'frozen' WHERE id = $1`, [b.walletId]);
    const before = (await pool.query(`SELECT count(*)::int AS n FROM transfers`)).rows[0].n;
    const res = await post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 500 }, { userId: a.userId });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('ACCOUNT_NOT_ACTIVE');
    expect((await pool.query(`SELECT count(*)::int AS n FROM transfers`)).rows[0].n).toBe(before);
    expect(await balanceOf(pool, a.walletId)).toBe(1_000);
  });

  it('cannot spend from someone else\'s wallet', async () => {
    const a = await createUser(app);
    const b = await createUser(app);
    await topup(app, a.userId, a.walletId, 1_000);
    const res = await post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 500 }, { userId: b.userId });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'FORBIDDEN' });
    expect(typeof res.body.request_id).toBe('string');
  });
});
