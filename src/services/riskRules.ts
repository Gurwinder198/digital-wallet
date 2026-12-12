import type { Tx } from '../db.js';

export type RiskAction = 'hold' | 'flag';
export type RiskedTransferType = 'topup' | 'p2p' | 'withdrawal';

export interface RiskRule {
  id: number;
  code: string;
  description: string;
  action: RiskAction;
  applies_to: RiskedTransferType[];
  amount_threshold: number | null;
  count_threshold: number | null;
  window_seconds: number | null;
}

export interface RuleHit {
  ruleId: number;
  code: string;
  action: RiskAction;
  details: Record<string, unknown>;
}

export interface RiskContext {
  type: RiskedTransferType;
  /** The user wallet the rule is about: the sender for p2p/withdrawal, the receiver for a top-up. */
  walletId: number;
  walletCreatedAt: Date;
  fromAccountId: number;
  toAccountId: number;
  amount: number;
}

/**
 * Runs every enabled rule inside the caller's transfer transaction, after the wallet row
 * is locked. Because the sender's row lock serialises all transfers out of that wallet,
 * the velocity and daily-limit counts cannot be raced by a parallel transfer.
 */
export async function evaluateRules(tx: Tx, ctx: RiskContext): Promise<RuleHit[]> {
  const { rows: rules } = await tx.query<RiskRule>(
    `SELECT id, code, description, action, applies_to, amount_threshold, count_threshold, window_seconds
       FROM risk_rules
      WHERE enabled AND $1 = ANY (applies_to)
      ORDER BY id`,
    [ctx.type],
  );

  const hits: RuleHit[] = [];
  for (const rule of rules) {
    const details = await RULES[rule.code]?.(tx, rule, ctx);
    if (details) hits.push({ ruleId: rule.id, code: rule.code, action: rule.action, details });
  }
  return hits;
}

type RuleFn = (tx: Tx, rule: RiskRule, ctx: RiskContext) => Promise<Record<string, unknown> | null>;

const RULES: Record<string, RuleFn> = {
  // No query: compares the request itself.
  async large_amount(_tx, rule, ctx) {
    return rule.amount_threshold !== null && ctx.amount > rule.amount_threshold
      ? { amount: ctx.amount, threshold: rule.amount_threshold }
      : null;
  },

  async large_topup(_tx, rule, ctx) {
    return rule.amount_threshold !== null && ctx.amount > rule.amount_threshold
      ? { amount: ctx.amount, threshold: rule.amount_threshold }
      : null;
  },

  // Index: transfers_from_created_idx (from_account_id, created_at) -> range scan of one wallet's last 24h.
  async daily_outflow_limit(tx, rule, ctx) {
    if (rule.amount_threshold === null || rule.window_seconds === null) return null;
    const { rows } = await tx.query<{ sent: number }>(
      `SELECT coalesce(sum(amount), 0)::bigint AS sent
         FROM transfers
        WHERE from_account_id = $1
          AND created_at > now() - make_interval(secs => $2)
          AND type IN ('p2p', 'withdrawal')
          AND status IN ('completed', 'held')`,
      [ctx.fromAccountId, rule.window_seconds],
    );
    const total = rows[0].sent + ctx.amount;
    return total > rule.amount_threshold
      ? { sent_in_window: rows[0].sent, with_this_transfer: total, threshold: rule.amount_threshold, window_seconds: rule.window_seconds }
      : null;
  },

  // Index: transfers_from_created_idx again, counting instead of summing.
  async velocity(tx, rule, ctx) {
    if (rule.count_threshold === null || rule.window_seconds === null) return null;
    const { rows } = await tx.query<{ n: number }>(
      `SELECT count(*)::bigint AS n
         FROM transfers
        WHERE from_account_id = $1
          AND created_at > now() - make_interval(secs => $2)
          AND type IN ('p2p', 'withdrawal')
          AND status IN ('completed', 'held')`,
      [ctx.fromAccountId, rule.window_seconds],
    );
    const count = rows[0].n + 1;
    return count > rule.count_threshold
      ? { transfers_in_window: count, threshold: rule.count_threshold, window_seconds: rule.window_seconds }
      : null;
  },

  // Index: transfers_payee_pair_idx (from_account_id, to_account_id) WHERE status = 'completed'.
  async new_payee_large(tx, rule, ctx) {
    if (rule.amount_threshold === null || ctx.amount <= rule.amount_threshold) return null;
    const { rows } = await tx.query(
      `SELECT 1 FROM transfers
        WHERE from_account_id = $1 AND to_account_id = $2 AND status = 'completed'
        LIMIT 1`,
      [ctx.fromAccountId, ctx.toAccountId],
    );
    return rows.length === 0 ? { amount: ctx.amount, threshold: rule.amount_threshold, first_payment_to_payee: true } : null;
  },

  // No extra query: the locked wallet row already carries created_at.
  async new_wallet_large(_tx, rule, ctx) {
    if (rule.amount_threshold === null || rule.window_seconds === null) return null;
    const ageSeconds = (Date.now() - ctx.walletCreatedAt.getTime()) / 1000;
    return ageSeconds < rule.window_seconds && ctx.amount > rule.amount_threshold
      ? { wallet_age_seconds: Math.round(ageSeconds), amount: ctx.amount, threshold: rule.amount_threshold }
      : null;
  },
};

export async function recordFlags(tx: Tx, transferId: number, hits: RuleHit[]): Promise<void> {
  for (const hit of hits) {
    await tx.query(
      `INSERT INTO risk_flags (transfer_id, rule_id, action, details) VALUES ($1, $2, $3, $4)`,
      [transferId, hit.ruleId, hit.action, JSON.stringify(hit.details)],
    );
  }
}
