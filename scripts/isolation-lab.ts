/**
 * Milestone 2, step 1: the two-session isolation lab, scripted.
 *
 * Opens two real PostgreSQL sessions (A and B) and interleaves their statements exactly as
 * you would in two psql windows, printing psql-style output. docs/isolation.md was produced
 * by this script; you can paste the same statements into two `psql` sessions to reproduce it.
 *
 *   DATABASE_ADMIN_URL=postgres://postgres:postgres@localhost:5432/postgres npm run lab:isolation
 */
import pg from 'pg';
import { migrate } from '../src/migrate.js';

const ADMIN_URL = process.env.DATABASE_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
const LAB_DB = 'wallet_isolation_lab';

function labUrl(): string {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${LAB_DB}`;
  return u.toString();
}

function formatResult(res: pg.QueryResult): string {
  if (!res.fields || res.fields.length === 0 || res.command !== 'SELECT') {
    if (res.command === 'UPDATE' || res.command === 'INSERT' || res.command === 'DELETE') return `${res.command}${res.command === 'INSERT' ? ' 0' : ''} ${res.rowCount}`;
    return res.command ?? '';
  }
  const cols = res.fields.map((f) => f.name);
  const rows = res.rows.map((r) => cols.map((c) => (r[c] === null ? '' : String(r[c]))));
  const widths = cols.map((c, i) => Math.max(c.length, ...rows.map((r) => r[i].length)));
  const header = ' ' + cols.map((c, i) => c.padStart(Math.floor((widths[i] + c.length) / 2)).padEnd(widths[i])).join(' | ') + ' ';
  const sep = cols.map((_, i) => '-'.repeat(widths[i] + 2)).join('+');
  const body = rows.map((r) => ' ' + r.map((v, i) => (/^-?\d+$/.test(v) ? v.padStart(widths[i]) : v.padEnd(widths[i]))).join(' | ') + ' ');
  return [header, sep, ...body, `(${rows.length} row${rows.length === 1 ? '' : 's'})`].join('\n');
}

const out: string[] = [];
const print = (s = '') => {
  out.push(s);
  console.log(s);
};

async function run(session: 'A' | 'B', client: pg.Client, sql: string): Promise<pg.QueryResult | null> {
  print(`${session}=> ${sql}`);
  try {
    const res = await client.query(sql);
    print(formatResult(res));
    return res;
  } catch (err: any) {
    print(`ERROR:  ${err.message}${err.code ? `\n        (SQLSTATE ${err.code})` : ''}`);
    return null;
  } finally {
    print();
  }
}

async function main() {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${LAB_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${LAB_DB}`);
  await admin.end();
  await migrate(labUrl());

  const setup = new pg.Client({ connectionString: labUrl() });
  await setup.connect();
  await setup.query(`INSERT INTO users (name, email, phone) VALUES ('Asha Rao', 'asha@lab.example', '+919000000001')`);
  await setup.query(`INSERT INTO accounts (id, kind, user_id, name, balance) VALUES
                       (101, 'user_wallet', 1, 'Main', 50000), (102, 'user_wallet', 1, 'Savings', 50000)`);
  await setup.end();

  const A = new pg.Client({ connectionString: labUrl() });
  const B = new pg.Client({ connectionString: labUrl() });
  await A.connect();
  await B.connect();
  const reset = `UPDATE accounts SET balance = 50000 WHERE id IN (101, 102)`;
  const resetName = `UPDATE users SET name = 'Asha Rao' WHERE id = 1`;

  print('-- Setup: wallet 101 (Main) and 102 (Savings) belong to user 1, Asha Rao. Balances in paise.');
  print();

  print('## Case 1: READ COMMITTED (the PostgreSQL default)');
  print();
  await B.query(reset);
  await run('A', A, 'BEGIN ISOLATION LEVEL READ COMMITTED;');
  await run('A', A, 'SELECT balance FROM accounts WHERE id = 101;');
  await run('B', B, 'UPDATE accounts SET balance = balance - 10000 WHERE id = 101;  -- autocommit');
  await run('A', A, 'SELECT balance FROM accounts WHERE id = 101;');
  await run('A', A, 'COMMIT;');

  print('## Case 2: REPEATABLE READ');
  print();
  await B.query(reset);
  await run('A', A, 'BEGIN ISOLATION LEVEL REPEATABLE READ;');
  await run('A', A, 'SELECT balance FROM accounts WHERE id = 101;');
  await run('B', B, 'UPDATE accounts SET balance = balance - 10000 WHERE id = 101;  -- autocommit');
  await run('A', A, 'SELECT balance FROM accounts WHERE id = 101;');
  await run('A', A, 'UPDATE accounts SET balance = balance - 5000 WHERE id = 101;');
  await run('A', A, 'ROLLBACK;');
  await run('B', B, 'SELECT balance FROM accounts WHERE id = 101;');

  print('## Case 3a: SERIALIZABLE, both sessions read a balance and write back a value computed from it');
  print();
  await B.query(reset);
  await run('A', A, 'BEGIN ISOLATION LEVEL SERIALIZABLE;');
  await run('B', B, 'BEGIN ISOLATION LEVEL SERIALIZABLE;');
  await run('A', A, 'SELECT balance FROM accounts WHERE id = 101;');
  await run('B', B, 'SELECT balance FROM accounts WHERE id = 101;');
  await run('A', A, 'UPDATE accounts SET balance = 50000 - 40000 WHERE id = 101;  -- app computed 50000 - 40000');
  await run('A', A, 'COMMIT;');
  await run('B', B, 'UPDATE accounts SET balance = 50000 - 30000 WHERE id = 101;  -- app computed 50000 - 30000');
  await run('B', B, 'ROLLBACK;');
  await run('A', A, 'SELECT balance FROM accounts WHERE id = 101;');

  print('## Case 3b: write skew. Rule: Main + Savings must stay >= 40000. Each session withdraws 35000 from a DIFFERENT wallet.');
  print('-- First under REPEATABLE READ: both commit and the rule is broken.');
  print();
  await B.query(reset);
  await run('A', A, 'BEGIN ISOLATION LEVEL REPEATABLE READ;');
  await run('B', B, 'BEGIN ISOLATION LEVEL REPEATABLE READ;');
  await run('A', A, 'SELECT sum(balance) AS total FROM accounts WHERE user_id = 1;');
  await run('B', B, 'SELECT sum(balance) AS total FROM accounts WHERE user_id = 1;');
  await run('A', A, 'UPDATE accounts SET balance = balance - 35000 WHERE id = 101;  -- 100000 - 35000 >= 40000, OK');
  await run('B', B, 'UPDATE accounts SET balance = balance - 35000 WHERE id = 102;  -- 100000 - 35000 >= 40000, OK');
  await run('A', A, 'COMMIT;');
  await run('B', B, 'COMMIT;');
  await run('A', A, 'SELECT sum(balance) AS total FROM accounts WHERE user_id = 1;  -- 30000: rule broken');
  print('-- Same steps under SERIALIZABLE:');
  print();
  await B.query(reset);
  await run('A', A, 'BEGIN ISOLATION LEVEL SERIALIZABLE;');
  await run('B', B, 'BEGIN ISOLATION LEVEL SERIALIZABLE;');
  await run('A', A, 'SELECT sum(balance) AS total FROM accounts WHERE user_id = 1;');
  await run('B', B, 'SELECT sum(balance) AS total FROM accounts WHERE user_id = 1;');
  await run('A', A, 'UPDATE accounts SET balance = balance - 35000 WHERE id = 101;');
  await run('B', B, 'UPDATE accounts SET balance = balance - 35000 WHERE id = 102;');
  await run('A', A, 'COMMIT;');
  await run('B', B, 'COMMIT;');
  await run('A', A, 'SELECT sum(balance) AS total FROM accounts WHERE user_id = 1;  -- 65000: rule kept');

  print('## Case 4: REPEATABLE READ with a join');
  print();
  await B.query(reset);
  await B.query(resetName);
  await run('A', A, 'BEGIN ISOLATION LEVEL REPEATABLE READ;');
  await run('A', A, 'SELECT a.id, a.balance, u.name FROM accounts a JOIN users u ON u.id = a.user_id WHERE a.user_id = 1 ORDER BY a.id;');
  await run('B', B, 'BEGIN;');
  await run('B', B, 'UPDATE accounts SET balance = balance + 7000 WHERE id = 102;');
  await run('B', B, `UPDATE users SET name = 'Asha R. Menon' WHERE id = 1;`);
  await run('B', B, `INSERT INTO accounts (id, kind, user_id, name, balance) VALUES (103, 'user_wallet', 1, 'Travel', 1);`);
  await run('B', B, 'COMMIT;');
  await run('A', A, 'SELECT a.id, a.balance, u.name FROM accounts a JOIN users u ON u.id = a.user_id WHERE a.user_id = 1 ORDER BY a.id;');
  await run('A', A, 'COMMIT;');
  await run('A', A, 'SELECT a.id, a.balance, u.name FROM accounts a JOIN users u ON u.id = a.user_id WHERE a.user_id = 1 ORDER BY a.id;');

  await A.end();
  await B.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
