/**
 * How much time do the fraud rules add to one transfer?
 * Runs sequential transfers through the real service with all rules enabled, then with all
 * rules disabled, and prints median / p95 latency of the whole transfer transaction.
 * Uses the wallet_perf database from `npm run perf:explain` (1M+ ledger entries) if present.
 *
 *   DATABASE_URL=postgres://postgres:postgres@localhost:5432/wallet_perf npm run perf:fraud
 */
import { performance } from 'node:perf_hooks';
import { config } from '../src/config.js';
import { createPool, inTransaction, setActor } from '../src/db.js';
import { createTransfer } from '../src/services/transfers.js';

const N = Number(process.env.N ?? 400);

function stats(ms: number[]) {
  const s = [...ms].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { median: q(0.5).toFixed(3), p95: q(0.95).toFixed(3), mean: (s.reduce((a, b) => a + b, 0) / s.length).toFixed(3) };
}

async function main() {
  const pool = createPool(config.databaseUrl, 2);
  // Two busy wallets with plenty of money and history, old enough to skip the new-wallet rule.
  const { rows } = await pool.query(
    `SELECT id FROM accounts WHERE kind = 'user_wallet' AND balance > 1000000 ORDER BY balance DESC LIMIT 2`,
  );
  if (rows.length < 2) throw new Error('need two funded wallets: run npm run perf:explain or npm run seed first');
  const [a, b] = rows.map((r) => r.id);
  // Velocity would fire after 10 transfers; raise it for the timing run, restore afterwards.
  const saved = await pool.query(`SELECT code, count_threshold, enabled FROM risk_rules`);

  const run = async (label: string) => {
    const times: number[] = [];
    for (let i = 0; i < N; i++) {
      const t0 = performance.now();
      await inTransaction(pool, 'READ COMMITTED', async (tx) => {
        await setActor(tx, 'perf');
        await createTransfer(tx, { type: 'p2p', fromWalletId: i % 2 ? a : b, toWalletId: i % 2 ? b : a, amount: 100, actorUserId: null });
      });
      times.push(performance.now() - t0);
    }
    console.log(`${label.padEnd(22)} ${JSON.stringify(stats(times.slice(20)))} ms (n=${N - 20}, after 20 warm-up)`);
  };

  try {
    await pool.query(`UPDATE risk_rules SET count_threshold = 1000000 WHERE code = 'velocity'`);
    await pool.query(`UPDATE risk_rules SET enabled = true`);
    await run('all rules enabled');
    await pool.query(`UPDATE risk_rules SET enabled = false`);
    await run('all rules disabled');
  } finally {
    for (const r of saved.rows) {
      await pool.query(`UPDATE risk_rules SET count_threshold = $2, enabled = $3 WHERE code = $1`, [r.code, r.count_threshold, r.enabled]);
    }
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
