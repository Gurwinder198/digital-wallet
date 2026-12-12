/**
 * Background worker: the nightly job. Runs reconciliation, then LLM explanations for the
 * day's risk flags, then idempotency-key cleanup. Each step has its own job_locks row, so a
 * second worker (or a manual POST /admin/reconciliation/run) cannot run the same step twice.
 */
import cron from 'node-cron';
import { config } from './config.js';
import { createPool } from './db.js';
import { AppError } from './errors.js';
import { explainRecentFlags } from './jobs/explainFlags.js';
import { deleteExpiredIdempotencyKeys, runReconciliation } from './jobs/reconciliation.js';
import { getLlmClient } from './llm/client.js';

const pool = createPool(config.databaseUrl, 4);

export async function nightly(trigger: 'schedule' | 'manual' = 'schedule'): Promise<void> {
  const log = (msg: string) => console.log(`[worker ${new Date().toISOString()}] ${msg}`);
  try {
    const r = await runReconciliation(pool, trigger);
    log(`reconciliation run ${r.runId}: ${r.status}, ${r.problems.length} problem(s)`);
  } catch (err) {
    if (err instanceof AppError && err.code === 'JOB_ALREADY_RUNNING') log('reconciliation already running elsewhere; skipped');
    else log(`reconciliation failed: ${(err as Error).message}`);
  }
  try {
    const e = await explainRecentFlags(pool, getLlmClient());
    log(`explained ${e.explained} risk flag(s), ${e.invalid} invalid LLM repl(ies)`);
  } catch (err) {
    log(`flag explanation failed: ${(err as Error).message}`);
  }
  try {
    log(`deleted ${await deleteExpiredIdempotencyKeys(pool)} idempotency key(s) older than 24h`);
  } catch (err) {
    log(`key cleanup failed: ${(err as Error).message}`);
  }
}

if (process.argv.includes('--once')) {
  nightly('manual').finally(() => pool.end());
} else {
  cron.schedule(config.nightlyCron, () => void nightly('schedule'), { timezone: config.timezone });
  console.log(`[worker] nightly job scheduled: "${config.nightlyCron}" (${config.timezone})`);
}
