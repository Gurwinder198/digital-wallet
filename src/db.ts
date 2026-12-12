import pg from 'pg';
import { config } from './config.js';

// BIGINT (int8) comes back from pg as a string by default. Money is whole paise and
// stays far below 2^53 (Rs 90 trillion), so we parse to number and refuse anything unsafe.
pg.types.setTypeParser(pg.types.builtins.INT8, (v: string) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`int8 value ${v} exceeds Number.MAX_SAFE_INTEGER`);
  return n;
});

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function createPool(connectionString = config.databaseUrl, max = config.poolSize): pg.Pool {
  const pool = new pg.Pool({ connectionString, max });
  pool.on('error', (err) => console.error('[db] idle client error', err));
  return pool;
}

export type IsolationLevel = 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE';

/**
 * Runs fn inside one explicit transaction. BEGIN and COMMIT/ROLLBACK are right here,
 * so every caller's transaction boundary is easy to see.
 */
export async function inTransaction<T>(
  pool: pg.Pool,
  isolation: IsolationLevel,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query(`BEGIN ISOLATION LEVEL ${isolation}`);
    const result = await fn(tx);
    await tx.query('COMMIT');
    return result;
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    tx.release();
  }
}

/** Records who is acting in this transaction; the transfers audit trigger reads it. */
export async function setActor(tx: Tx, actor: string, reason?: string): Promise<void> {
  await tx.query(`SELECT set_config('app.actor', $1, true), set_config('app.reason', $2, true)`, [
    actor,
    reason ?? '',
  ]);
}
