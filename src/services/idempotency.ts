/**
 * Idempotency keys: a retried POST moves money at most once.
 *
 * Atomic mode (all money endpoints):
 *
 *   BEGIN ISOLATION LEVEL READ COMMITTED
 *   INSERT INTO idempotency_keys ... ON CONFLICT (user_id, key) DO NOTHING RETURNING id
 *     - no row back  -> someone used this key before. ROLLBACK and answer from their row:
 *                       same body hash -> replay saved status + body byte for byte
 *                       other body     -> 422 IDEMPOTENCY_KEY_MISMATCH
 *     - row back     -> we own the key. If a twin request is racing us, its INSERT is now
 *                       blocked on our uncommitted unique-index entry until we finish.
 *   SAVEPOINT work
 *   ... the transfer (locks, ledger entries, balances) in the SAME transaction ...
 *   UPDATE idempotency_keys SET status = 'completed', response_code, response_body
 *   COMMIT                -> key, transfer and saved response become visible together
 *
 * A business error (e.g. INSUFFICIENT_FUNDS) rolls back to the savepoint, so no money moves,
 * and is then saved as the key's response: a retry gets the same 422, not a second attempt.
 * An unexpected error (bug, DB down) rolls back everything, key included, so the client
 * can safely retry later.
 *
 * Two-phase mode (POST /statement/ask) is for handlers that call slow external services
 * (an LLM) and move no money: the key is committed as 'in_progress' first, so no DB
 * transaction is held open during the network call. A twin request meanwhile gets 409.
 */
import { createHash } from 'node:crypto';
import type pg from 'pg';
import { AppError, errorBody } from '../errors.js';
import type { Tx } from '../db.js';

export interface IdempotentRequest {
  userId: number | null;
  key: string;
  method: string;
  path: string;
  body: unknown;
  requestId: string;
}

export interface HandlerResult {
  statusCode: number;
  body: unknown;
}

export interface IdempotentResponse {
  statusCode: number;
  /** Already-serialised JSON, sent as-is so that a replay is byte-identical. */
  payload: string;
  replayed: boolean;
}

/** Deterministic JSON: object keys sorted, so {"a":1,"b":2} and {"b":2,"a":1} hash the same. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function requestHash(method: string, path: string, body: unknown): string {
  return createHash('sha256').update(`${method.toUpperCase()} ${path}\n${canonicalJson(body)}`).digest('hex');
}

interface KeyRow {
  status: 'in_progress' | 'completed';
  request_hash: string;
  response_code: number | null;
  response_body: string | null;
}

function answerFromExistingKey(row: KeyRow, hash: string, req: IdempotentRequest): IdempotentResponse {
  if (row.request_hash !== hash) {
    return {
      statusCode: 422,
      payload: JSON.stringify(
        errorBody('IDEMPOTENCY_KEY_MISMATCH', 'This Idempotency-Key was already used with a different request body', req.requestId),
      ),
      replayed: false,
    };
  }
  if (row.status !== 'completed' || row.response_code === null || row.response_body === null) {
    return {
      statusCode: 409,
      payload: JSON.stringify(
        errorBody('IDEMPOTENCY_KEY_IN_PROGRESS', 'A request with this Idempotency-Key is still being processed; retry shortly', req.requestId),
      ),
      replayed: false,
    };
  }
  return { statusCode: row.response_code, payload: row.response_body, replayed: true };
}

/**
 * A final answer worth saving against the key. Transient failures (the LLM is down, the job
 * is already running) are not saved: the key is released so the same retry can succeed later.
 */
function businessError(err: unknown, requestId: string): HandlerResult | null {
  if (err instanceof AppError && err.statusCode < 500 && err.code !== 'JOB_ALREADY_RUNNING') {
    return { statusCode: err.statusCode, body: errorBody(err.code, err.message, requestId, err.extra) };
  }
  return null;
}

const INSERT_KEY = `
  INSERT INTO idempotency_keys (user_id, key, request_method, request_path, request_hash, status)
  VALUES ($1, $2, $3, $4, $5, 'in_progress')
  ON CONFLICT ON CONSTRAINT idempotency_keys_user_key_uq DO NOTHING
  RETURNING id`;

const SELECT_KEY = `
  SELECT status, request_hash, response_code, response_body
    FROM idempotency_keys
   WHERE user_id IS NOT DISTINCT FROM $1 AND key = $2`;

const COMPLETE_KEY = `
  UPDATE idempotency_keys
     SET status = 'completed', response_code = $2, response_body = $3, completed_at = now()
   WHERE id = $1`;

export async function runIdempotent(
  pool: pg.Pool,
  req: IdempotentRequest,
  handler: (tx: Tx) => Promise<HandlerResult>,
): Promise<IdempotentResponse> {
  const hash = requestHash(req.method, req.path, req.body);
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN ISOLATION LEVEL READ COMMITTED');

    const inserted = await tx.query<{ id: number }>(INSERT_KEY, [req.userId, req.key, req.method, req.path, hash]);
    if (inserted.rowCount === 0) {
      // Seen before. ON CONFLICT waited for the other transaction to finish, so its row is committed.
      const { rows } = await tx.query<KeyRow>(SELECT_KEY, [req.userId, req.key]);
      await tx.query('ROLLBACK');
      return answerFromExistingKey(rows[0], hash, req);
    }
    const keyId = inserted.rows[0].id;

    await tx.query('SAVEPOINT work');
    let result: HandlerResult;
    try {
      result = await handler(tx);
    } catch (err) {
      const mapped = businessError(err, req.requestId);
      if (!mapped) throw err;
      await tx.query('ROLLBACK TO SAVEPOINT work'); // undo any partial money movement, keep the key
      result = mapped;
    }

    const payload = JSON.stringify(result.body);
    await tx.query(COMPLETE_KEY, [keyId, result.statusCode, payload]);
    await tx.query('COMMIT');
    return { statusCode: result.statusCode, payload, replayed: false };
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    tx.release();
  }
}

export async function runIdempotentTwoPhase(
  pool: pg.Pool,
  req: IdempotentRequest,
  handler: () => Promise<HandlerResult>,
): Promise<IdempotentResponse> {
  const hash = requestHash(req.method, req.path, req.body);

  // Phase 1: claim the key and commit straight away.
  const inserted = await pool.query<{ id: number }>(INSERT_KEY, [req.userId, req.key, req.method, req.path, hash]);
  if (inserted.rowCount === 0) {
    const { rows } = await pool.query<KeyRow>(SELECT_KEY, [req.userId, req.key]);
    return answerFromExistingKey(rows[0], hash, req);
  }
  const keyId = inserted.rows[0].id;

  // Phase 2: do the work outside any transaction, then save the response.
  let result: HandlerResult;
  try {
    result = await handler();
  } catch (err) {
    const mapped = businessError(err, req.requestId);
    if (!mapped) {
      await pool.query('DELETE FROM idempotency_keys WHERE id = $1', [keyId]); // release the key for a retry
      throw err;
    }
    result = mapped;
  }
  const payload = JSON.stringify(result.body);
  await pool.query(COMPLETE_KEY, [keyId, result.statusCode, payload]);
  return { statusCode: result.statusCode, payload, replayed: false };
}
