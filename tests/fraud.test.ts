/** Milestone 5 part A: fraud rules, holds, admin review, reversals and the audit log. */
import type pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { explainRecentFlags } from '../src/jobs/explainFlags.js';
import { MockLlmClient } from '../src/llm/client.js';
import { balanceOf, createUser, freshDatabase, get, makeApp, post, topup } from './helpers.js';

let pool: pg.Pool;
let app: FastifyInstance;

beforeAll(async () => {
  ({ pool } = await freshDatabase('fraud'));
  app = makeApp(pool);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

async function entriesFor(transferId: number): Promise<number> {
  return (await pool.query(`SELECT count(*)::int AS n FROM ledger_entries WHERE transfer_id = $1`, [transferId])).rows[0].n;
}

async function pair(fundsA = 20_000_000) {
  const a = await createUser(app, 'Asha Rao');
  const b = await createUser(app, 'Rahul Iyer');
  await topup(app, a.userId, a.walletId, fundsA);
  return { a, b };
}

describe('hold rules', () => {
  it('holds a large transfer: 202, no money moves, admin can see it', async () => {
    const { a, b } = await pair();
    const res = await post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 6_000_000 }, { userId: a.userId });
    expect(res.status).toBe(202);
    expect(res.body.transfer.status).toBe('held');
    expect(res.body.flags).toContainEqual({ rule: 'large_amount', action: 'hold' });
    expect(await entriesFor(res.body.transfer.id)).toBe(0);
    expect(await balanceOf(pool, a.walletId)).toBe(20_000_000);
    expect(await balanceOf(pool, b.walletId)).toBe(0);

    const queue = await get(app, '/admin/transfers/held', { admin: true });
    expect(queue.body.transfers.map((t: any) => t.id)).toContain(res.body.transfer.id);
    expect((await get(app, '/admin/transfers/held')).status).toBe(401);
  });

  it('release moves the money and is recorded in the audit log', async () => {
    const { a, b } = await pair();
    const held = await post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 6_000_000 }, { userId: a.userId });
    const id = held.body.transfer.id;
    const rel = await post(app, `/admin/transfers/${id}/release`, { reason: 'verified with customer by phone' }, { admin: true });
    expect(rel.status).toBe(200);
    expect(rel.body.transfer.status).toBe('completed');
    expect(await entriesFor(id)).toBe(2);
    expect(await balanceOf(pool, a.walletId)).toBe(14_000_000);
    expect(await balanceOf(pool, b.walletId)).toBe(6_000_000);

    const detail = await get(app, `/transfers/${id}`, { admin: true });
    expect(detail.body.status_history.map((h: any) => [h.old_status, h.new_status, h.changed_by, h.reason])).toEqual([
      [null, 'held', `user:${a.userId}`, null],
      ['held', 'completed', 'admin', 'verified with customer by phone'],
    ]);

    const again = await post(app, `/admin/transfers/${id}/release`, {}, { admin: true });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('INVALID_STATE');
  });

  it('reject leaves the money where it was', async () => {
    const { a, b } = await pair();
    const held = await post(app, `/wallets/${a.walletId}/withdraw`, { amount: 5_500_000 }, { userId: a.userId });
    expect(held.status).toBe(202);
    expect(held.body.fee_transfer).toBeNull(); // no fee until the withdrawal actually happens
    const rej = await post(app, `/admin/transfers/${held.body.transfer.id}/reject`, { reason: 'customer did not confirm' }, { admin: true });
    expect(rej.status).toBe(200);
    expect(rej.body.transfer.status).toBe('rejected');
    expect(await balanceOf(pool, a.walletId)).toBe(20_000_000);
    void b;
  });

  it('release re-checks funds: the payer spent the money while the transfer was held', async () => {
    const { a, b } = await pair(6_000_000);
    const held = await post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 5_500_000 }, { userId: a.userId });
    expect(held.status).toBe(202);
    const spend = await post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 1_000_000 }, { userId: a.userId });
    expect(spend.status).toBe(201);
    const rel = await post(app, `/admin/transfers/${held.body.transfer.id}/release`, {}, { admin: true });
    expect(rel.status).toBe(422);
    expect(rel.body.code).toBe('INSUFFICIENT_FUNDS');
    const t = await get(app, `/transfers/${held.body.transfer.id}`, { admin: true });
    expect(t.body.transfer.status).toBe('held');
  });

  it('daily outflow limit holds the transfer that crosses Rs 1,00,000 in 24h', async () => {
    const { a, b } = await pair();
    const amounts = [4_000_000, 4_000_000, 4_000_000];
    const statuses = [];
    for (const amount of amounts) {
      statuses.push((await post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount }, { userId: a.userId })).status);
    }
    expect(statuses).toEqual([201, 201, 202]);
  });

  it('thresholds live in risk_rules, not code', async () => {
    const { a, b } = await pair();
    await pool.query(`UPDATE risk_rules SET amount_threshold = 100000 WHERE code = 'large_amount'`); // Rs 1,000
    try {
      const res = await post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 150_000 }, { userId: a.userId });
      expect(res.status).toBe(202);
    } finally {
      await pool.query(`UPDATE risk_rules SET amount_threshold = 5000000 WHERE code = 'large_amount'`);
    }
    await pool.query(`UPDATE risk_rules SET enabled = false WHERE code = 'large_amount'`);
    try {
      const res = await post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 6_000_000 }, { userId: a.userId });
      expect(res.status).toBe(201);
    } finally {
      await pool.query(`UPDATE risk_rules SET enabled = true WHERE code = 'large_amount'`);
    }
  });
});

describe('flag rules (allowed, with a flag)', () => {
  it('velocity: more than 10 transfers a minute are flagged but still go through', async () => {
    const { a, b } = await pair(100_000);
    const results = [];
    for (let i = 0; i < 12; i++) {
      results.push(await post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 100 }, { userId: a.userId }));
    }
    expect(results.every((r) => r.status === 201)).toBe(true);
    const flagged = results.filter((r) => r.body.flags.some((f: any) => f.rule === 'velocity'));
    expect(flagged).toHaveLength(2);
  });

  it('new payee + large amount is flagged the first time only', async () => {
    const { a, b } = await pair();
    await pool.query(`UPDATE accounts SET created_at = now() - interval '30 days' WHERE id = $1`, [a.walletId]);
    const first = await post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 1_500_000 }, { userId: a.userId });
    const second = await post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 1_500_000 }, { userId: a.userId });
    expect(first.status).toBe(201);
    expect(first.body.flags).toEqual([{ rule: 'new_payee_large', action: 'flag' }]);
    expect(second.body.flags).toEqual([]);
  });

  it('a brand-new wallet sending more than Rs 5,000 is flagged', async () => {
    const { a, b } = await pair();
    const res = await post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 600_000 }, { userId: a.userId });
    expect(res.body.flags).toContainEqual({ rule: 'new_wallet_large', action: 'flag' });
  });
});

describe('LLM explanations of flags (nightly step)', () => {
  it('stores a label and a two-sentence explanation for every flag of the day', async () => {
    const llm = new MockLlmClient();
    const result = await explainRecentFlags(pool, llm);
    expect(result.explained).toBeGreaterThan(0);
    const { rows } = await pool.query(`SELECT llm_label, llm_explanation, llm_model FROM risk_flags`);
    expect(rows.every((r) => r.llm_label === 'review' && r.llm_model === 'mock')).toBe(true);
    expect(rows[0].llm_explanation.split(/(?<=[.!?])\s/).length).toBeLessThanOrEqual(2);
    // The prompt carried the rule and the last 10 transfers as JSON.
    const prompt = llm.calls[0].user;
    const data = JSON.parse(prompt.replace(/^<data>\n/, '').replace(/\n<\/data>$/, ''));
    expect(data.flag.rule).toBeTypeOf('string');
    expect(data.recent_transfers.length).toBeLessThanOrEqual(10);
    // Already explained flags are not sent again.
    expect((await explainRecentFlags(pool, llm)).explained).toBe(0);
  });
});

describe('reversals', () => {
  it('a reversal is a new transfer that mirrors the original; history is untouched', async () => {
    const { a, b } = await pair(100_000);
    const t = await post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 40_000 }, { userId: a.userId });
    const id = t.body.transfer.id;
    const rev = await post(app, `/admin/transfers/${id}/reverse`, { reason: 'sent to wrong person' }, { admin: true });
    expect(rev.status).toBe(201);
    expect(rev.body.reversal).toMatchObject({ type: 'reversal', reverses_transfer_id: id, amount: 40_000, status: 'completed' });
    expect(await balanceOf(pool, a.walletId)).toBe(100_000);
    expect(await balanceOf(pool, b.walletId)).toBe(0);
    expect(await entriesFor(id)).toBe(2); // the original lines are still there
    expect((await get(app, `/transfers/${id}`, { admin: true })).body.transfer.status).toBe('reversed');

    const twice = await post(app, `/admin/transfers/${id}/reverse`, { reason: 'again' }, { admin: true });
    expect(twice.status).toBe(409);
  });

  it('cannot reverse if the receiver has already spent the money', async () => {
    const { a, b } = await pair(100_000);
    const c = await createUser(app);
    const t = await post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 40_000 }, { userId: a.userId });
    await post(app, '/transfers', { from_wallet_id: b.walletId, to_wallet_id: c.walletId, amount: 30_000 }, { userId: b.userId });
    const rev = await post(app, `/admin/transfers/${t.body.transfer.id}/reverse`, { reason: 'dispute' }, { admin: true });
    expect(rev.status).toBe(422);
    expect(rev.body.code).toBe('INSUFFICIENT_FUNDS');
  });

  it('a withdrawal fee is its own transfer and can be refunded on its own', async () => {
    const { a } = await pair(100_000);
    const w = await post(app, `/wallets/${a.walletId}/withdraw`, { amount: 10_000 }, { userId: a.userId });
    expect(w.status).toBe(201);
    expect(await balanceOf(pool, a.walletId)).toBe(89_500);
    const refund = await post(app, `/admin/transfers/${w.body.fee_transfer.id}/reverse`, { reason: 'fee waived' }, { admin: true });
    expect(refund.status).toBe(201);
    expect(await balanceOf(pool, a.walletId)).toBe(90_000);
  });
});

describe('statement pagination', () => {
  it('offset and cursor pagination return the same entries, newest first', async () => {
    const { a, b } = await pair(100_000);
    for (let i = 0; i < 25; i++) {
      await post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 10 + i }, { userId: a.userId });
    }
    const byOffset: number[] = [];
    for (let offset = 0; ; offset += 10) {
      const page = await get(app, `/wallets/${a.walletId}/statement?limit=10&offset=${offset}`, { userId: a.userId });
      byOffset.push(...page.body.entries.map((e: any) => e.entry_id));
      if (page.body.pagination.next_offset === null) break;
    }
    const byCursor: number[] = [];
    let cursor: string | null = null;
    do {
      const url: string = `/wallets/${a.walletId}/statement?limit=10&paginate=cursor${cursor ? `&cursor=${cursor}` : ''}`;
      const page = await get(app, url, { userId: a.userId });
      byCursor.push(...page.body.entries.map((e: any) => e.entry_id));
      cursor = page.body.pagination.next_cursor;
    } while (cursor);
    expect(byOffset).toHaveLength(26);
    expect(byCursor).toEqual(byOffset);
    const first = (await get(app, `/wallets/${a.walletId}/statement?limit=1`, { userId: a.userId })).body.entries[0];
    expect(first).toMatchObject({ direction: 'debit', amount: 34, counterparty: { user_name: 'Rahul Iyer' } });
    expect((await get(app, `/wallets/${a.walletId}/statement`, { userId: b.userId })).status).toBe(403);
  });
});
