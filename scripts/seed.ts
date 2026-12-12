/**
 * Seed script: 1,000 users, 2,000 wallets, 100,000 transfers by default.
 *
 *   npm run seed                                   # defaults
 *   npm run seed -- --users 1000 --wallets-per-user 2 --transfers 500000
 *   docker compose run --rm api node dist/scripts/seed.js
 */
import { config } from '../src/config.js';
import { createPool } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { seedBulk } from '../src/seedData.js';

function arg(name: string, fallback: number): number {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? Number(process.argv[i + 1]) : fallback;
}

async function main() {
  await migrate(config.databaseUrl);
  const pool = createPool(config.databaseUrl, 2);
  const opts = { users: arg('users', 1000), walletsPerUser: arg('wallets-per-user', 2), transfers: arg('transfers', 100_000) };
  console.log(`seeding ${JSON.stringify(opts)} into ${new URL(config.databaseUrl).pathname.slice(1)} ...`);
  const r = await seedBulk(pool, opts);
  console.log(`done in ${(r.ms / 1000).toFixed(1)}s: ${r.users} users, ${r.wallets} wallets, ${r.transfers} transfers, ${r.entries} ledger entries`);
  const sample = await pool.query(
    `SELECT u.id AS user_id, u.name, a.id AS wallet_id, a.balance FROM users u JOIN accounts a ON a.user_id = u.id
      ORDER BY u.id DESC, a.id LIMIT 2`,
  );
  console.log('try:', sample.rows.map((r) => `curl -H "X-User-Id: ${r.user_id}" localhost:${config.port}/wallets/${r.wallet_id}`).join('\n     '));
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
