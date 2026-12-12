/**
 * Nightly reconciliation. Proves the books are right, or records exactly what is wrong.
 *
 *  - All checks run in ONE `REPEATABLE READ` transaction: every query sees the same
 *    snapshot, so a transfer committed half-way through the run cannot make one check
 *    disagree with another.
 *  - Only one run at a time: the transaction starts with
 *    `SELECT ... FROM job_locks WHERE job_name = 'reconciliation' FOR UPDATE NOWAIT`.
 *    A second run fails immediately with lock_not_available and exits.
 *  - The job reports; it never fixes. One reconciliation_runs row per run, one
 *    reconciliation_problems row per problem.
 */
import type pg from 'pg';
import { AppError } from '../errors.js';

export interface Problem {
  check_name: string;
  entity_type: 'ledger' | 'transfer' | 'account' | 'ledger_entry';
  entity_id: number | null;
  expected: number | null;
  actual: number | null;
  details: Record<string, unknown>;
}

export interface ReconciliationResult {
  runId: number;
  status: 'passed' | 'failed';
  startedAt: Date;
  finishedAt: Date;
  checksRun: number;
  problems: Problem[];
}

/** Each check is one SQL statement; they are exported so scripts/explain-checks.ts can EXPLAIN them. */
export const CHECK_SQL = {
  // 1. Everything balances. Full scan of ledger_entries: fine for a nightly job.
  ledger_balanced: `
    SELECT coalesce(sum(amount) FILTER (WHERE direction = 'debit'), 0)::bigint  AS debits,
           coalesce(sum(amount) FILTER (WHERE direction = 'credit'), 0)::bigint AS credits
      FROM ledger_entries`,

  // 2. Every transfer balances, and its lines add up to the transfer amount.
  transfer_balanced: `
    SELECT t.id, t.amount,
           coalesce(sum(e.amount) FILTER (WHERE e.direction = 'debit'), 0)::bigint  AS debits,
           coalesce(sum(e.amount) FILTER (WHERE e.direction = 'credit'), 0)::bigint AS credits,
           count(*)::int AS lines
      FROM transfers t
      JOIN ledger_entries e ON e.transfer_id = t.id
     GROUP BY t.id, t.amount
    HAVING coalesce(sum(e.amount) FILTER (WHERE e.direction = 'debit'), 0)
        <> coalesce(sum(e.amount) FILTER (WHERE e.direction = 'credit'), 0)
        OR coalesce(sum(e.amount) FILTER (WHERE e.direction = 'debit'), 0) <> t.amount
     ORDER BY t.id`,

  // 3. Stored wallet balances equal the balance computed from entries.
  stored_balance_matches: `
    SELECT a.id, a.balance AS stored, coalesce(x.computed, 0)::bigint AS computed
      FROM accounts a
      LEFT JOIN (SELECT account_id,
                        sum(CASE WHEN direction = 'credit' THEN amount ELSE -amount END) AS computed
                   FROM ledger_entries
                  GROUP BY account_id) x ON x.account_id = a.id
     WHERE a.kind = 'user_wallet'
       AND a.balance IS DISTINCT FROM coalesce(x.computed, 0)
     ORDER BY a.id`,

  // 4. No user wallet's computed balance is below zero.
  no_overdraft: `
    SELECT a.id, x.computed::bigint AS computed
      FROM accounts a
      JOIN (SELECT account_id,
                   sum(CASE WHEN direction = 'credit' THEN amount ELSE -amount END) AS computed
              FROM ledger_entries
             GROUP BY account_id) x ON x.account_id = a.id
     WHERE a.kind = 'user_wallet' AND x.computed < 0
     ORDER BY a.id`,

  // 5a. Every posted transfer has entries.
  transfer_without_entries: `
    SELECT t.id, t.amount
      FROM transfers t
     WHERE t.status IN ('completed', 'reversed')
       AND NOT EXISTS (SELECT 1 FROM ledger_entries e WHERE e.transfer_id = t.id)
     ORDER BY t.id`,

  // 5b. Every entry has a transfer (the FK makes this impossible unless someone bypassed it).
  entry_without_transfer: `
    SELECT e.id, e.transfer_id, e.amount
      FROM ledger_entries e
     WHERE NOT EXISTS (SELECT 1 FROM transfers t WHERE t.id = e.transfer_id)
     ORDER BY e.id`,

  // 5c. Held or rejected transfers must not have moved money.
  unposted_transfer_with_entries: `
    SELECT t.id, t.status, count(*)::int AS lines
      FROM transfers t
      JOIN ledger_entries e ON e.transfer_id = t.id
     WHERE t.status IN ('held', 'rejected')
     GROUP BY t.id, t.status
     ORDER BY t.id`,
} as const;

export async function runReconciliation(
  pool: pg.Pool,
  trigger: 'schedule' | 'manual' | 'test' = 'manual',
): Promise<ReconciliationResult> {
  const startedAt = new Date();
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    try {
      await tx.query(`SELECT job_name FROM job_locks WHERE job_name = 'reconciliation' FOR UPDATE NOWAIT`);
    } catch (err: any) {
      if (err.code === '55P03') throw new AppError(409, 'JOB_ALREADY_RUNNING', 'A reconciliation run is already in progress');
      throw err;
    }
    await tx.query(`UPDATE job_locks SET last_started_at = $1 WHERE job_name = 'reconciliation'`, [startedAt]);

    const problems: Problem[] = [];
    let checksRun = 0;

    const g = (await tx.query(CHECK_SQL.ledger_balanced)).rows[0];
    checksRun++;
    if (g.debits !== g.credits) {
      problems.push({ check_name: 'ledger_balanced', entity_type: 'ledger', entity_id: null, expected: g.debits, actual: g.credits,
        details: { total_debits: g.debits, total_credits: g.credits, difference: g.debits - g.credits } });
    }

    for (const r of (await tx.query(CHECK_SQL.transfer_balanced)).rows) {
      const unbalanced = r.debits !== r.credits;
      problems.push({ check_name: 'transfer_balanced', entity_type: 'transfer', entity_id: r.id,
        expected: unbalanced ? r.debits : r.amount, actual: unbalanced ? r.credits : r.debits,
        details: { amount: r.amount, debits: r.debits, credits: r.credits, lines: r.lines } });
    }
    checksRun++;

    for (const r of (await tx.query(CHECK_SQL.stored_balance_matches)).rows) {
      problems.push({ check_name: 'stored_balance_matches', entity_type: 'account', entity_id: r.id,
        expected: r.computed, actual: r.stored, details: { computed_from_entries: r.computed, stored: r.stored } });
    }
    checksRun++;

    for (const r of (await tx.query(CHECK_SQL.no_overdraft)).rows) {
      problems.push({ check_name: 'no_overdraft', entity_type: 'account', entity_id: r.id, expected: 0, actual: r.computed,
        details: { computed_balance: r.computed } });
    }
    checksRun++;

    for (const r of (await tx.query(CHECK_SQL.transfer_without_entries)).rows) {
      problems.push({ check_name: 'transfer_without_entries', entity_type: 'transfer', entity_id: r.id, expected: r.amount, actual: 0, details: {} });
    }
    for (const r of (await tx.query(CHECK_SQL.entry_without_transfer)).rows) {
      problems.push({ check_name: 'entry_without_transfer', entity_type: 'ledger_entry', entity_id: r.id, expected: null, actual: r.amount,
        details: { missing_transfer_id: r.transfer_id } });
    }
    for (const r of (await tx.query(CHECK_SQL.unposted_transfer_with_entries)).rows) {
      problems.push({ check_name: 'unposted_transfer_with_entries', entity_type: 'transfer', entity_id: r.id, expected: 0, actual: r.lines,
        details: { status: r.status } });
    }
    checksRun++;

    const counts = (
      await tx.query(`SELECT (SELECT count(*) FROM accounts)::bigint AS accounts,
                             (SELECT count(*) FROM transfers)::bigint AS transfers,
                             (SELECT count(*) FROM ledger_entries)::bigint AS entries`)
    ).rows[0];

    const finishedAt = new Date();
    const status = problems.length === 0 ? 'passed' : 'failed';
    const { rows } = await tx.query<{ id: number }>(
      `INSERT INTO reconciliation_runs (trigger, started_at, finished_at, status, checks_run, problems_found,
                                        accounts_checked, transfers_checked, entries_checked)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [trigger, startedAt, finishedAt, status, checksRun, problems.length, counts.accounts, counts.transfers, counts.entries],
    );
    const runId = rows[0].id;
    for (const p of problems) {
      await tx.query(
        `INSERT INTO reconciliation_problems (run_id, check_name, entity_type, entity_id, expected, actual, details)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [runId, p.check_name, p.entity_type, p.entity_id, p.expected, p.actual, JSON.stringify(p.details)],
      );
    }
    await tx.query(`UPDATE job_locks SET last_finished_at = $1 WHERE job_name = 'reconciliation'`, [finishedAt]);
    await tx.query('COMMIT');
    return { runId, status, startedAt, finishedAt, checksRun, problems };
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => undefined);
    if (!(err instanceof AppError)) {
      // Record the failed run outside the rolled-back transaction, then rethrow.
      await pool
        .query(
          `INSERT INTO reconciliation_runs (trigger, started_at, finished_at, status, error_message)
           VALUES ($1, $2, now(), 'error', $3)`,
          [trigger, startedAt, (err as Error).message],
        )
        .catch(() => undefined);
    }
    throw err;
  } finally {
    tx.release();
  }
}

export async function deleteExpiredIdempotencyKeys(pool: pg.Pool, olderThanHours = 24): Promise<number> {
  const { rowCount } = await pool.query(
    `DELETE FROM idempotency_keys WHERE created_at < now() - make_interval(hours => $1)`,
    [olderThanHours],
  );
  return rowCount ?? 0;
}
