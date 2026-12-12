/**
 * Performance lab (Milestones 4 and 5):
 *   - seeds ~1,000,000 ledger entries (500k transfers) into a scratch database
 *   - EXPLAIN (ANALYZE, BUFFERS) every reconciliation check
 *   - statement pagination: OFFSET 100000 vs keyset cursor on a wallet with 120k entries
 *   - the cost of indexes on writes
 *
 *   DATABASE_ADMIN_URL=postgres://postgres:postgres@localhost:5432/postgres npm run perf:explain
 *   (add --keep to reuse an already-seeded wallet_perf database)
 */
import pg from 'pg';
import { createPool } from '../src/db.js';
import { CHECK_SQL } from '../src/jobs/reconciliation.js';
import { migrate } from '../src/migrate.js';
import { seedBulk } from '../src/seedData.js';

const ADMIN_URL = process.env.DATABASE_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
const DB = 'wallet_perf';
const keep = process.argv.includes('--keep');

function dbUrl(): string {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${DB}`;
  return u.toString();
}

async function explain(pool: pg.Pool, title: string, sql: string, params: unknown[] = []): Promise<void> {
  const { rows } = await pool.query(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${sql}`, params);
  console.log(`\n### ${title}\n`);
  console.log('```');
  console.log(rows.map((r) => r['QUERY PLAN']).join('\n'));
  console.log('```');
}

async function main() {
  if (!keep) {
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    await migrate(dbUrl());
  }
  const pool = createPool(dbUrl(), 4);

  if (!keep) {
    const seeded = await seedBulk(pool, { users: 1000, walletsPerUser: 2, transfers: 500_000 });
    console.log(`seeded: ${JSON.stringify(seeded)}`);

    // A "whale" wallet with 120,000 entries, for the deep-pagination experiment.
    const t0 = Date.now();
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.actor', 'seed', true)`);
      const u = await c.query(`INSERT INTO users (name, email, phone) VALUES ('Whale Merchant', 'whale@perf.example', '+919999999999') RETURNING id`);
      const w = await c.query(`INSERT INTO accounts (kind, user_id, name, balance) VALUES ('user_wallet', $1, 'Main', 0) RETURNING id`, [u.rows[0].id]);
      await c.query(
        `WITH t AS (
           INSERT INTO transfers (type, status, amount, from_account_id, to_account_id, created_at, updated_at)
           SELECT 'topup', 'completed', 100, (SELECT id FROM accounts WHERE system_code = 'cash_in'), $1,
                  now() - interval '200 days' + g * interval '1 minute', now() - interval '200 days' + g * interval '1 minute'
             FROM generate_series(1, 120000) g
           RETURNING id, from_account_id, to_account_id, amount, created_at)
         INSERT INTO ledger_entries (transfer_id, account_id, direction, amount, balance_after, created_at)
         SELECT id, from_account_id, 'debit', amount, NULL, created_at FROM t
         UNION ALL
         SELECT id, to_account_id, 'credit', amount, sum(amount) OVER (ORDER BY created_at, id), created_at FROM t`,
        [w.rows[0].id],
      );
      await c.query(`UPDATE accounts SET balance = 12000000 WHERE id = $1`, [w.rows[0].id]);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    await pool.query('ANALYZE');
    console.log(`whale wallet seeded in ${Date.now() - t0} ms`);
  }

  const counts = (await pool.query(`SELECT (SELECT count(*) FROM ledger_entries) AS entries, (SELECT count(*) FROM transfers) AS transfers, (SELECT count(*) FROM accounts) AS accounts`)).rows[0];
  console.log(`\nledger_entries=${counts.entries} transfers=${counts.transfers} accounts=${counts.accounts}`);
  const whale = (await pool.query(`SELECT a.id FROM accounts a JOIN users u ON u.id = a.user_id WHERE u.email = 'whale@perf.example'`)).rows[0].id;

  console.log('\n## Reconciliation checks');
  for (const [name, sql] of Object.entries(CHECK_SQL)) await explain(pool, name, sql);

  console.log('\n## Statement pagination on a wallet with 120,000 entries');
  const select = `SELECT e.id, e.transfer_id, e.direction, e.amount, e.balance_after, e.created_at FROM ledger_entries e WHERE e.account_id = $1`;
  await explain(pool, 'OFFSET 0 LIMIT 20', `${select} ORDER BY e.created_at DESC, e.id DESC LIMIT 20 OFFSET 0`, [whale]);
  await explain(pool, 'OFFSET 100000 LIMIT 20', `${select} ORDER BY e.created_at DESC, e.id DESC LIMIT 20 OFFSET 100000`, [whale]);
  const cur = (await pool.query(`${select} ORDER BY e.created_at DESC, e.id DESC LIMIT 1 OFFSET 99999`, [whale])).rows[0];
  await explain(
    pool,
    'cursor (created_at, id) < (row 100000) LIMIT 20',
    `${select} AND (e.created_at, e.id) < ($2::timestamptz, $3::bigint) ORDER BY e.created_at DESC, e.id DESC LIMIT 20`,
    [whale, cur.created_at, cur.id],
  );

  console.log('\n## Fraud-rule queries on the busiest sender');
  const busy = (await pool.query(`SELECT from_account_id AS id FROM transfers WHERE type = 'p2p' GROUP BY 1 ORDER BY count(*) DESC LIMIT 1`)).rows[0].id;
  const other = (await pool.query(`SELECT to_account_id AS id FROM transfers WHERE from_account_id = $1 AND type = 'p2p' LIMIT 1`, [busy])).rows[0].id;
  await explain(pool, 'daily_outflow_limit', `SELECT coalesce(sum(amount), 0) FROM transfers WHERE from_account_id = $1 AND created_at > now() - make_interval(secs => 86400) AND type IN ('p2p','withdrawal') AND status IN ('completed','held')`, [busy]);
  await explain(pool, 'velocity', `SELECT count(*) FROM transfers WHERE from_account_id = $1 AND created_at > now() - make_interval(secs => 60) AND type IN ('p2p','withdrawal') AND status IN ('completed','held')`, [busy]);
  await explain(pool, 'new_payee_large', `SELECT 1 FROM transfers WHERE from_account_id = $1 AND to_account_id = $2 AND status = 'completed' LIMIT 1`, [busy, other]);

  console.log('\n## The cost of indexes on writes: inserting 200,000 ledger lines into a copy table');
  for (const indexes of [0, 1, 2]) {
    await pool.query(`DROP TABLE IF EXISTS ledger_copy`);
    await pool.query(`CREATE UNLOGGED TABLE ledger_copy (LIKE ledger_entries INCLUDING DEFAULTS)`);
    await pool.query(`ALTER TABLE ledger_copy ADD PRIMARY KEY (id)`);
    if (indexes >= 1) await pool.query(`CREATE INDEX ON ledger_copy (account_id, created_at DESC, id DESC)`);
    if (indexes >= 2) await pool.query(`CREATE INDEX ON ledger_copy (transfer_id)`);
    const t0 = Date.now();
    await pool.query(`INSERT INTO ledger_copy SELECT * FROM ledger_entries ORDER BY id LIMIT 200000`);
    console.log(`- primary key + ${indexes} secondary index(es): ${Date.now() - t0} ms`);
  }
  await pool.query(`DROP TABLE IF EXISTS ledger_copy`);
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
