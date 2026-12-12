/**
 * Set-based bulk seeding: users, wallets and a balanced transfer history, written with a few
 * INSERT ... SELECT statements in one transaction (seconds instead of minutes).
 *
 * The data goes through every database guard the app relies on: the double-entry constraint
 * trigger, the status audit trigger, the foreign keys and CHECK (balance >= 0).
 *
 * Shape: every wallet gets one opening top-up of Rs 1,00,000 dated 91 days ago, then the
 * remaining transfers are small peer payments (Rs 1 - Rs 100) between random wallets spread
 * over the last 90 days. A wallet would need ~1,000 outgoing payments to run dry, so running
 * balances stay positive; balance_after is computed with a window function.
 */
import type pg from 'pg';

const FIRST = ['Asha', 'Rahul', 'Priya', 'Arjun', 'Neha', 'Vikram', 'Ananya', 'Rohan', 'Kavya', 'Aditya', 'Meera', 'Karan', 'Isha', 'Siddharth', 'Pooja', 'Nikhil', 'Divya', 'Manish', 'Sneha', 'Varun'];
const LAST = ['Sharma', 'Verma', 'Iyer', 'Nair', 'Reddy', 'Gupta', 'Mehta', 'Kapoor', 'Das', 'Joshi', 'Patel', 'Rao', 'Singh', 'Menon', 'Bose'];
const NOTES = ['rent', 'dinner', 'groceries', 'movie tickets', 'cab', 'electricity bill', 'birthday gift', 'chai', 'books', 'trip share', null, null, null];

export interface SeedOptions {
  users: number;
  walletsPerUser: number;
  transfers: number;
}

export interface SeedResult {
  users: number;
  wallets: number;
  transfers: number;
  entries: number;
  ms: number;
}

export async function seedBulk(pool: pg.Pool, opts: SeedOptions): Promise<SeedResult> {
  const started = Date.now();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.actor', 'seed', true)`);
    const { rows: base } = await client.query<{ next: number }>(`SELECT coalesce(max(id), 0)::bigint + 1 AS next FROM users`);
    const tag = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;

    // Users. Email and phone are unique per run thanks to the tag and the id offset.
    const { rows: users } = await client.query<{ id: number }>(
      `INSERT INTO users (name, email, phone, kyc_status)
       SELECT ($4::text[])[1 + (g % array_length($4::text[], 1))] || ' ' || ($5::text[])[1 + ((g / 20) % array_length($5::text[], 1))],
              'seed-' || $3 || '-' || g || '@example.com',
              '+91' || (6000000000 + ($2::bigint + g) % 3999999999)::text,
              CASE WHEN g % 10 = 0 THEN 'pending' ELSE 'verified' END
         FROM generate_series(1, $1::int) g
       RETURNING id`,
      [opts.users, base[0].next, tag, FIRST, LAST],
    );
    const userIds = users.map((u) => u.id);

    // Wallets: Main, then Savings, ...
    await client.query(
      `CREATE TEMP TABLE seed_wallets ON COMMIT DROP AS
       WITH ins AS (
         INSERT INTO accounts (kind, user_id, name, balance, created_at)
         SELECT 'user_wallet', u, (ARRAY['Main', 'Savings', 'Travel', 'Bills'])[w], 0, now() - interval '100 days'
           FROM unnest($1::bigint[]) u, generate_series(1, $2::int) w
         RETURNING id)
       SELECT row_number() OVER (ORDER BY id) AS n, id FROM ins`,
      [userIds, opts.walletsPerUser],
    );
    const walletCount = userIds.length * opts.walletsPerUser;
    const cashIn = (await client.query(`SELECT id FROM accounts WHERE system_code = 'cash_in'`)).rows[0].id;
    const p2pCount = Math.max(0, opts.transfers - walletCount);
    const topupCount = Math.min(walletCount, opts.transfers);

    // Transfers: opening top-ups, then random peer payments. Kept in a temp table to post the entries.
    await client.query(
      `CREATE TEMP TABLE seed_transfers ON COMMIT DROP AS
       WITH topups AS (
         INSERT INTO transfers (type, status, amount, from_account_id, to_account_id, note, created_at, updated_at)
         SELECT 'topup', 'completed', 10000000, $1, w.id, 'opening balance',
                now() - interval '91 days' + w.n * interval '1 millisecond',
                now() - interval '91 days' + w.n * interval '1 millisecond'
           FROM seed_wallets w WHERE w.n <= $2
         RETURNING id, type, amount, from_account_id, to_account_id, created_at),
       pairs AS (
         SELECT g,
                1 + floor(random() * $4)::int AS a,
                1 + floor(random() * ($4 - 1))::int AS b_raw,
                now() - random() * interval '90 days' AS at,
                100 + floor(random() * 9901)::bigint AS amount,
                ($5::text[])[1 + floor(random() * array_length($5::text[], 1))::int] AS note
           FROM generate_series(1, $3::int) g),
       p2p AS (
         INSERT INTO transfers (type, status, amount, from_account_id, to_account_id, note, created_at, updated_at)
         SELECT 'p2p', 'completed', p.amount, wa.id, wb.id, p.note, p.at, p.at
           FROM pairs p
           JOIN seed_wallets wa ON wa.n = p.a
           JOIN seed_wallets wb ON wb.n = CASE WHEN p.b_raw >= p.a THEN p.b_raw + 1 ELSE p.b_raw END
         RETURNING id, type, amount, from_account_id, to_account_id, created_at)
       SELECT * FROM topups UNION ALL SELECT * FROM p2p`,
      [cashIn, topupCount, p2pCount, walletCount, NOTES],
    );

    // Two lines per transfer; balance_after = running sum per wallet (wallets start at 0).
    const entries = await client.query(
      `INSERT INTO ledger_entries (transfer_id, account_id, direction, amount, balance_after, created_at)
       SELECT l.transfer_id, l.account_id, l.direction, l.amount,
              CASE WHEN l.is_wallet THEN sum(l.signed) OVER (PARTITION BY l.account_id ORDER BY l.created_at, l.transfer_id) END,
              l.created_at
         FROM (SELECT t.id AS transfer_id, t.from_account_id AS account_id, 'debit' AS direction, t.amount,
                      -t.amount AS signed, t.type <> 'topup' AS is_wallet, t.created_at
                 FROM seed_transfers t
               UNION ALL
               SELECT t.id, t.to_account_id, 'credit', t.amount, t.amount, true, t.created_at
                 FROM seed_transfers t) l
        ORDER BY l.created_at, l.transfer_id, l.direction DESC`,
    );

    await client.query(
      `UPDATE accounts a
          SET balance = s.balance
         FROM (SELECT e.account_id, sum(CASE WHEN e.direction = 'credit' THEN e.amount ELSE -e.amount END) AS balance
                 FROM ledger_entries e JOIN seed_wallets w ON w.id = e.account_id
                GROUP BY e.account_id) s
        WHERE a.id = s.account_id`,
    );
    const transferCount = (await client.query(`SELECT count(*)::int AS n FROM seed_transfers`)).rows[0].n;
    await client.query('COMMIT');
    await client.query('ANALYZE');
    return { users: userIds.length, wallets: walletCount, transfers: transferCount, entries: entries.rowCount ?? 0, ms: Date.now() - started };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
