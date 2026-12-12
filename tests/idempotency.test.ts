/** Milestone 3 acceptance tests: never charge twice. */
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { balanceOf, createUser, freshDatabase, makeApp, post, topup } from './helpers.js';

let pool: pg.Pool;
let app: FastifyInstance;

beforeAll(async () => {
  ({ pool } = await freshDatabase('idempotency'));
  app = makeApp(pool);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

async function transfersFrom(walletId: number): Promise<number> {
  return (await pool.query(`SELECT count(*)::int AS n FROM transfers WHERE from_account_id = $1`, [walletId])).rows[0].n;
}

describe('idempotency keys', () => {
  it('the same request sent 5 times in a row creates 1 transfer and 5 identical responses', async () => {
    const a = await createUser(app);
    const b = await createUser(app);
    await topup(app, a.userId, a.walletId, 10_000);
    const key = randomUUID();
    const body = { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 2_500, note: 'dinner' };

    const responses = [];
    for (let i = 0; i < 5; i++) responses.push(await post(app, '/transfers', body, { userId: a.userId, key }));

    expect(responses.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
    expect(new Set(responses.map((r) => r.raw)).size).toBe(1); // byte-for-byte identical
    expect(responses.map((r) => r.headers['idempotent-replayed'])).toEqual(['false', 'true', 'true', 'true', 'true']);
    expect(await transfersFrom(a.walletId)).toBe(1);
    expect(await balanceOf(pool, a.walletId)).toBe(7_500);
    expect(await balanceOf(pool, b.walletId)).toBe(2_500);
  });

  it('the same key sent 10 times in parallel still creates exactly 1 transfer', async () => {
    for (let round = 0; round < 5; round++) {
      const a = await createUser(app);
      const b = await createUser(app);
      await topup(app, a.userId, a.walletId, 10_000);
      const key = randomUUID();
      const body = { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 1_000 };

      const responses = await Promise.all(Array.from({ length: 10 }, () => post(app, '/transfers', body, { userId: a.userId, key })));

      expect(responses.every((r) => r.status === 201)).toBe(true);
      expect(new Set(responses.map((r) => r.raw)).size).toBe(1);
      expect(responses.filter((r) => r.headers['idempotent-replayed'] === 'false')).toHaveLength(1);
      expect(await transfersFrom(a.walletId)).toBe(1);
      expect(await balanceOf(pool, a.walletId)).toBe(9_000);
    }
  });

  it('the same key with a different amount returns 422 and no money moves', async () => {
    const a = await createUser(app);
    const b = await createUser(app);
    await topup(app, a.userId, a.walletId, 10_000);
    const key = randomUUID();
    const first = await post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 1_000 }, { userId: a.userId, key });
    expect(first.status).toBe(201);

    const second = await post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 9_000 }, { userId: a.userId, key });
    expect(second.status).toBe(422);
    expect(second.body.code).toBe('IDEMPOTENCY_KEY_MISMATCH');
    expect(await transfersFrom(a.walletId)).toBe(1);
    expect(await balanceOf(pool, a.walletId)).toBe(9_000);
    expect(await balanceOf(pool, b.walletId)).toBe(1_000);
  });

  it('key order in the JSON body does not change the request hash', async () => {
    const a = await createUser(app);
    const b = await createUser(app);
    await topup(app, a.userId, a.walletId, 10_000);
    const key = randomUUID();
    const r1 = await post(app, '/transfers', { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 100 }, { userId: a.userId, key });
    const r2 = await post(app, '/transfers', { amount: 100, to_wallet_id: b.walletId, from_wallet_id: a.walletId }, { userId: a.userId, key });
    expect(r2.status).toBe(201);
    expect(r2.raw).toBe(r1.raw);
  });

  it('rejects a POST without an Idempotency-Key with 400', async () => {
    const a = await createUser(app);
    const res = await post(app, `/wallets/${a.walletId}/topup`, { amount: 100 }, { userId: a.userId, key: null });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const bad = await post(app, `/wallets/${a.walletId}/topup`, { amount: 100 }, { userId: a.userId, key: 'not-a-uuid' });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('IDEMPOTENCY_KEY_INVALID');
    expect(await balanceOf(pool, a.walletId)).toBe(0);
  });

  it('a business error is saved too: the retry gets the same 422, even after the wallet is topped up', async () => {
    const a = await createUser(app);
    const b = await createUser(app);
    const key = randomUUID();
    const body = { from_wallet_id: a.walletId, to_wallet_id: b.walletId, amount: 5_000 };
    const first = await post(app, '/transfers', body, { userId: a.userId, key });
    expect(first.status).toBe(422);
    expect(first.body.code).toBe('INSUFFICIENT_FUNDS');

    await topup(app, a.userId, a.walletId, 10_000);
    const retry = await post(app, '/transfers', body, { userId: a.userId, key });
    expect(retry.status).toBe(422);
    expect(retry.raw).toBe(first.raw);
    expect(await balanceOf(pool, a.walletId)).toBe(10_000);

    const fresh = await post(app, '/transfers', body, { userId: a.userId }); // a new key is a new attempt
    expect(fresh.status).toBe(201);
  });

  it('keys are unique per user: two users may use the same key independently', async () => {
    const a = await createUser(app);
    const b = await createUser(app);
    const key = randomUUID();
    const ra = await post(app, `/wallets/${a.walletId}/topup`, { amount: 700 }, { userId: a.userId, key });
    const rb = await post(app, `/wallets/${b.walletId}/topup`, { amount: 900 }, { userId: b.userId, key });
    expect([ra.status, rb.status]).toEqual([201, 201]);
    expect(await balanceOf(pool, a.walletId)).toBe(700);
    expect(await balanceOf(pool, b.walletId)).toBe(900);
  });

  it('works for withdrawals: one withdrawal and one fee, however often it is retried', async () => {
    const a = await createUser(app);
    await topup(app, a.userId, a.walletId, 10_000);
    const key = randomUUID();
    const responses = await Promise.all(
      Array.from({ length: 6 }, () => post(app, `/wallets/${a.walletId}/withdraw`, { amount: 3_000 }, { userId: a.userId, key })),
    );
    expect(new Set(responses.map((r) => r.raw)).size).toBe(1);
    expect(responses[0].body.transfer.type).toBe('withdrawal');
    expect(responses[0].body.fee_transfer).toMatchObject({ type: 'fee', amount: 500, parent_transfer_id: responses[0].body.transfer.id });
    expect(await balanceOf(pool, a.walletId)).toBe(10_000 - 3_000 - 500);
  });
});

describe('transient failures release the key', () => {
  it('an LLM outage is not saved: the same key works once the LLM is back', async () => {
    const { AppError } = await import('../src/errors.js');
    const { MockLlmClient } = await import('../src/llm/client.js');
    let down = true;
    const llm = new MockLlmClient(() => {
      if (down) throw new AppError(503, 'LLM_UNAVAILABLE', 'provider timeout');
      return JSON.stringify({ type: 4, from: '2026-01-01', to: '2026-12-31' });
    });
    const flaky = makeApp(pool, llm);
    const a = await createUser(flaky);
    const key = randomUUID();
    const ask = () => post(flaky, `/users/${a.userId}/statement/ask`, { question: 'how many transfers this year?' }, { userId: a.userId, key });
    const first = await ask();
    expect(first.status).toBe(503);
    expect(first.body.code).toBe('LLM_UNAVAILABLE');
    down = false;
    const second = await ask();
    expect(second.status).toBe(200);
    expect(second.headers['idempotent-replayed']).toBe('false');
    const third = await ask();
    expect(third.raw).toBe(second.raw);
    expect(third.headers['idempotent-replayed']).toBe('true');
    await flaky.close();
  });
});
