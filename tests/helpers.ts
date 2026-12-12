import { randomInt, randomUUID } from 'node:crypto';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { createPool } from '../src/db.js';
import type { LlmClient } from '../src/llm/client.js';
import { migrate } from '../src/migrate.js';

/** Server-level URL (any database); each test file gets its own fresh database from it. */
export const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
export const ADMIN_KEY = 'dev-admin-key';

export function urlFor(dbName: string): string {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${dbName}`;
  return u.toString();
}

/** Drops and recreates a database, runs every migration, returns a pool for it. */
export async function freshDatabase(name: string, poolSize = 30): Promise<{ pool: pg.Pool; url: string }> {
  const dbName = `wallet_test_${name}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();
  const url = urlFor(dbName);
  await migrate(url);
  return { pool: createPool(url, poolSize), url };
}

export function makeApp(pool: pg.Pool, llm?: LlmClient): FastifyInstance {
  return buildApp({ pool, llm });
}

export interface CallOptions {
  userId?: number;
  admin?: boolean;
  key?: string | null;
}

export async function post(app: FastifyInstance, url: string, body: unknown, opts: CallOptions = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.key !== null) headers['idempotency-key'] = opts.key ?? randomUUID();
  if (opts.userId !== undefined) headers['x-user-id'] = String(opts.userId);
  if (opts.admin) headers['x-admin-key'] = ADMIN_KEY;
  const res = await app.inject({ method: 'POST', url, headers, payload: JSON.stringify(body) });
  return { status: res.statusCode, body: res.json(), raw: res.body, headers: res.headers };
}

export async function get(app: FastifyInstance, url: string, opts: CallOptions = {}) {
  const headers: Record<string, string> = {};
  if (opts.userId !== undefined) headers['x-user-id'] = String(opts.userId);
  if (opts.admin) headers['x-admin-key'] = ADMIN_KEY;
  const res = await app.inject({ method: 'GET', url, headers });
  return { status: res.statusCode, body: res.json() };
}

let counter = 0;
/** Creates a user (with a Main wallet) through the API. */
export async function createUser(app: FastifyInstance, name = 'Test User'): Promise<{ userId: number; walletId: number }> {
  counter++;
  const unique = `${Date.now()}${counter}${Math.floor(Math.random() * 1000)}`;
  const res = await post(app, '/users', {
    name,
    email: `u${unique}@test.example`,
    phone: `+918${String(randomInt(0, 1e9)).padStart(9, '0')}`,
    kyc_status: 'verified',
  });
  if (res.status !== 201) throw new Error(`createUser failed: ${res.raw}`);
  return { userId: res.body.user.id, walletId: res.body.wallets[0].id };
}

export async function topup(app: FastifyInstance, userId: number, walletId: number, amount: number) {
  const res = await post(app, `/wallets/${walletId}/topup`, { amount }, { userId });
  if (res.status !== 201) throw new Error(`topup failed: ${res.raw}`);
  return res.body;
}

export async function balanceOf(pool: pg.Pool, accountId: number): Promise<number> {
  return (await pool.query(`SELECT balance FROM accounts WHERE id = $1`, [accountId])).rows[0].balance;
}

export async function ledgerTotals(pool: pg.Pool): Promise<{ debits: number; credits: number }> {
  return (
    await pool.query(`SELECT coalesce(sum(amount) FILTER (WHERE direction = 'debit'), 0)::bigint AS debits,
                             coalesce(sum(amount) FILTER (WHERE direction = 'credit'), 0)::bigint AS credits
                        FROM ledger_entries`)
  ).rows[0];
}
