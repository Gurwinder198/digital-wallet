/** Stretch milestone: consistent hashing + cross-shard transfers across three real databases. */
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HashRing } from '../src/sharding/hashRing.js';
import { ShardedWallet, type WalletRef } from '../src/sharding/shardedWallet.js';
import { freshDatabase } from './helpers.js';

describe('consistent hash ring', () => {
  const keys = Array.from({ length: 20_000 }, (_, i) => `user:${i * 7919 + 13}`);

  it('spreads keys roughly evenly across shards', () => {
    const ring = new HashRing(['shard-a', 'shard-b', 'shard-c', 'shard-d']);
    const counts: Record<string, number> = {};
    for (const k of keys) counts[ring.nodeFor(k)] = (counts[ring.nodeFor(k)] ?? 0) + 1;
    for (const n of ring.nodes) {
      expect(counts[n] / keys.length).toBeGreaterThan(0.18);
      expect(counts[n] / keys.length).toBeLessThan(0.32);
    }
  });

  it('adding a 5th shard moves about 1/5 of keys, all of them onto the new shard', () => {
    const ring = new HashRing(['shard-a', 'shard-b', 'shard-c', 'shard-d']);
    const before = new Map(keys.map((k) => [k, ring.nodeFor(k)]));
    ring.addNode('shard-e');
    let moved = 0;
    for (const k of keys) {
      const now = ring.nodeFor(k);
      if (now !== before.get(k)) {
        moved++;
        expect(now).toBe('shard-e');
      }
    }
    expect(moved / keys.length).toBeGreaterThan(0.14);
    expect(moved / keys.length).toBeLessThan(0.26);

    // Contrast: modulo hashing moves most keys when going from 4 to 5 shards.
    const h = (k: string) => Number.parseInt(k.split(':')[1], 10);
    const movedModulo = keys.filter((k) => h(k) % 4 !== h(k) % 5).length;
    expect(movedModulo / keys.length).toBeGreaterThan(0.75);
  });

  it('removing a shard only moves that shard\'s keys', () => {
    const ring = new HashRing(['shard-a', 'shard-b', 'shard-c']);
    const before = new Map(keys.map((k) => [k, ring.nodeFor(k)]));
    ring.removeNode('shard-b');
    for (const k of keys) {
      if (before.get(k) !== 'shard-b') expect(ring.nodeFor(k)).toBe(before.get(k));
    }
  });
});

describe('sharded wallet across 3 PostgreSQL databases', () => {
  const pools: Record<string, pg.Pool> = {};
  let wallet: ShardedWallet;
  let n = 0;

  beforeAll(async () => {
    for (const name of ['shard_a', 'shard_b', 'shard_c']) pools[name] = (await freshDatabase(name, 10)).pool;
    wallet = new ShardedWallet(pools);
  });
  afterAll(async () => {
    await Promise.all(Object.values(pools).map((p) => p.end()));
  });

  async function userOn(shard: string | null, avoid?: string): Promise<WalletRef & { shard: string }> {
    for (;;) {
      n++;
      const u = await wallet.createUser(`Shard User ${n}`, `shard${n}-${Date.now()}@test.example`, `+9177${String(n).padStart(9, '0')}`);
      if ((shard === null || u.shard === shard) && u.shard !== avoid) return u;
    }
  }

  it('routes each user, and all of their wallets, to one shard', async () => {
    const u = await userOn(null);
    expect(u.shard).toBe(wallet.shardOf(u.userId));
    const { rows } = await pools[u.shard].query(`SELECT count(*)::int AS n FROM users WHERE id = $1`, [u.userId]);
    expect(rows[0].n).toBe(1);
    for (const other of Object.keys(pools).filter((s) => s !== u.shard)) {
      expect((await pools[other].query(`SELECT count(*)::int AS n FROM users WHERE id = $1`, [u.userId])).rows[0].n).toBe(0);
    }
  });

  it('same-shard transfers are ordinary single-database transactions', async () => {
    const a = await userOn('shard_a');
    const b = await userOn('shard_a');
    await wallet.topup(a, 10_000);
    const r = await wallet.transfer(a, b, 4_000);
    expect(r.kind).toBe('same_shard');
    expect(await wallet.balance(a)).toBe(6_000);
    expect(await wallet.balance(b)).toBe(4_000);
  });

  it('cross-shard transfer completes via the saga and the global books balance', async () => {
    const a = await userOn(null);
    const b = await userOn(null, a.shard);
    await wallet.topup(a, 10_000);
    const r = await wallet.transfer(a, b, 2_500);
    expect(r).toMatchObject({ kind: 'cross_shard', status: 'completed', fromShard: a.shard, toShard: b.shard });
    expect(await wallet.balance(a)).toBe(7_500);
    expect(await wallet.balance(b)).toBe(2_500);
    const books = await wallet.checkGlobalBooks();
    expect(books).toMatchObject({ balanced: true, interchangeTotal: 0, inTransit: 0 });
  });

  it('insufficient funds fails on the sender shard and nothing is in transit', async () => {
    const a = await userOn(null);
    const b = await userOn(null, a.shard);
    await expect(wallet.transfer(a, b, 1)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect((await wallet.checkGlobalBooks()).inTransit).toBe(0);
  });

  it('a crash after the debit leaves money in transit; recovery finishes it exactly once', async () => {
    const a = await userOn(null);
    const b = await userOn(null, a.shard);
    await wallet.topup(a, 10_000);
    await expect(wallet.transfer(a, b, 3_000, { failAfterDebit: true })).rejects.toThrow(/simulated crash/);

    expect(await wallet.balance(a)).toBe(7_000);
    expect(await wallet.balance(b)).toBe(0);
    const mid = await wallet.checkGlobalBooks();
    expect(mid).toMatchObject({ balanced: true, interchangeTotal: 3_000, inTransit: 3_000 });

    // Recovery runs twice in parallel and once more: the receipt's primary key allows one credit.
    await Promise.all([wallet.resumePendingSagas(), wallet.resumePendingSagas()]);
    await wallet.resumePendingSagas();
    expect(await wallet.balance(b)).toBe(3_000);
    expect(await wallet.checkGlobalBooks()).toMatchObject({ balanced: true, interchangeTotal: 0, inTransit: 0 });
  });

  it('a receiver that cannot accept money gets the sender refunded', async () => {
    const a = await userOn(null);
    const b = await userOn(null, a.shard);
    await wallet.topup(a, 10_000);
    await pools[b.shard].query(`UPDATE accounts SET status = 'closed' WHERE id = $1`, [b.walletId]);
    const r = await wallet.transfer(a, b, 1_000);
    expect(r).toMatchObject({ kind: 'cross_shard', status: 'refunded' });
    expect(await wallet.balance(a)).toBe(10_000);
    expect(await wallet.checkGlobalBooks()).toMatchObject({ balanced: true, inTransit: 0, interchangeTotal: 0 });
  });

  it('many concurrent cross-shard transfers never overdraw and keep the global books balanced', async () => {
    const a = await userOn(null);
    const b = await userOn(null, a.shard);
    await wallet.topup(a, 50_000);
    const results = await Promise.allSettled(Array.from({ length: 60 }, () => wallet.transfer(a, b, 1_000)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(50);
    expect(await wallet.balance(a)).toBe(0);
    expect(await wallet.balance(b)).toBe(50_000);
    expect(await wallet.checkGlobalBooks()).toMatchObject({ balanced: true, inTransit: 0 });
  });
});
