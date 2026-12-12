/**
 * THE MONEY PATH.
 *
 * Every function here runs inside a transaction that the caller has already opened with
 * `BEGIN ISOLATION LEVEL READ COMMITTED` (see services/idempotency.ts and db.ts) and that
 * the caller commits. Correctness under concurrency comes from:
 *
 *   1. SELECT ... FOR UPDATE on every user wallet the transfer touches, one row at a time,
 *      always in ascending account id order (no lock cycles, so no deadlocks).
 *   2. Re-reading the balance from the locked row and rejecting if it is too low.
 *   3. Writing the transfer, its balanced ledger entries and the stored balances in the
 *      same transaction. The CHECK (balance >= 0) and the deferred double-entry trigger
 *      are a second line of defence if this code is ever wrong.
 *
 * System accounts (cash_in, cash_out, fee_revenue) are never locked or updated: their
 * balance is computed from ledger entries. Otherwise every top-up in the country would
 * queue on the single cash_in row.
 */
import type { Tx } from '../db.js';
import { AppError, errors } from '../errors.js';
import { evaluateRules, recordFlags, type RuleHit } from './riskRules.js';

export type TransferType = 'topup' | 'p2p' | 'withdrawal' | 'fee' | 'reversal';
export type TransferStatus = 'held' | 'completed' | 'rejected' | 'reversed';
type Direction = 'debit' | 'credit';

export interface TransferRow {
  id: number;
  type: TransferType;
  status: TransferStatus;
  amount: number;
  from_account_id: number;
  to_account_id: number;
  reverses_transfer_id: number | null;
  parent_transfer_id: number | null;
  initiated_by_user_id: number | null;
  note: string | null;
  created_at: Date;
}

interface LockedWallet {
  id: number;
  user_id: number;
  balance: number;
  status: string;
  created_at: Date;
}

export interface Leg {
  accountId: number;
  direction: Direction;
  amount: number;
  isWallet: boolean;
}

export interface TransferOutcome {
  transfer: TransferRow;
  feeTransfer: TransferRow | null;
  flags: { rule: string; action: 'hold' | 'flag' }[];
}

export interface CreateTransferInput {
  type: 'topup' | 'p2p' | 'withdrawal';
  /** Sender wallet (p2p, withdrawal). */
  fromWalletId?: number;
  /** Receiver wallet (p2p, topup). */
  toWalletId?: number;
  amount: number;
  note?: string | null;
  /** The authenticated user, or null for an admin/system caller (skips the ownership check). */
  actorUserId: number | null;
  /** Only seed scripts and tests set this; the API always uses now(). */
  createdAt?: Date;
}

const TRANSFER_COLUMNS = `id, type, status, amount, from_account_id, to_account_id, reverses_transfer_id,
  parent_transfer_id, initiated_by_user_id, note, created_at`;

export async function systemAccountId(tx: Tx, code: 'cash_in' | 'cash_out' | 'fee_revenue' | 'interchange'): Promise<number> {
  const { rows } = await tx.query<{ id: number }>(`SELECT id FROM accounts WHERE system_code = $1`, [code]);
  if (!rows[0]) throw new Error(`system account ${code} is missing; run migrations`);
  return rows[0].id;
}

/**
 * Locks the given user wallets with SELECT ... FOR UPDATE, one statement per row, in
 * ascending id order. Two transfers A->B and B->A both lock min(A,B) first, so neither
 * can hold one lock while waiting for the other.
 */
export async function lockWallets(tx: Tx, walletIds: number[]): Promise<Map<number, LockedWallet>> {
  const ordered = [...new Set(walletIds)].sort((a, b) => a - b);
  const locked = new Map<number, LockedWallet>();
  for (const id of ordered) {
    const { rows } = await tx.query<LockedWallet & { kind: string }>(
      `SELECT id, kind, user_id, balance, status, created_at
         FROM accounts
        WHERE id = $1
          FOR UPDATE`,
      [id],
    );
    const row = rows[0];
    if (!row) throw errors.notFound(`Wallet ${id}`);
    if (row.kind !== 'user_wallet') throw errors.invalidAccount(`Account ${id} is not a user wallet`);
    locked.set(id, row);
  }
  return locked;
}

/**
 * Writes the ledger lines of one transfer and moves the stored wallet balances.
 * The caller must already hold the locks on every wallet in `legs`.
 */
export async function postEntries(tx: Tx, transferId: number, legs: Leg[], createdAt?: Date): Promise<void> {
  for (const leg of legs) {
    let balanceAfter: number | null = null;
    if (leg.isWallet) {
      const delta = leg.direction === 'credit' ? leg.amount : -leg.amount;
      const { rows } = await tx.query<{ balance: number }>(
        `UPDATE accounts SET balance = balance + $2 WHERE id = $1 RETURNING balance`,
        [leg.accountId, delta],
      );
      balanceAfter = rows[0].balance;
    }
    await tx.query(
      `INSERT INTO ledger_entries (transfer_id, account_id, direction, amount, balance_after, created_at)
       VALUES ($1, $2, $3, $4, $5, coalesce($6::timestamptz, now()))`,
      [transferId, leg.accountId, leg.direction, leg.amount, balanceAfter, createdAt ?? null],
    );
  }
}

export async function insertTransfer(
  tx: Tx,
  t: {
    type: TransferType;
    status: 'held' | 'completed';
    amount: number;
    from: number;
    to: number;
    reverses?: number | null;
    parent?: number | null;
    actorUserId: number | null;
    note?: string | null;
    createdAt?: Date;
  },
): Promise<TransferRow> {
  const { rows } = await tx.query<TransferRow>(
    `INSERT INTO transfers (type, status, amount, from_account_id, to_account_id, reverses_transfer_id,
                            parent_transfer_id, initiated_by_user_id, note, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, coalesce($10::timestamptz, now()), coalesce($10::timestamptz, now()))
     RETURNING ${TRANSFER_COLUMNS}`,
    [t.type, t.status, t.amount, t.from, t.to, t.reverses ?? null, t.parent ?? null, t.actorUserId, t.note ?? null, t.createdAt ?? null],
  );
  return rows[0];
}

async function withdrawalFee(tx: Tx): Promise<number> {
  const { rows } = await tx.query<{ value: number }>(
    `SELECT value FROM platform_settings WHERE key = 'withdrawal_fee_paise'`,
  );
  return rows[0]?.value ?? 0;
}

/** Posts the fee for a withdrawal as its own transfer (type 'fee') linked to the withdrawal. */
async function chargeWithdrawalFee(tx: Tx, withdrawal: TransferRow, fee: number, createdAt?: Date): Promise<TransferRow | null> {
  if (fee <= 0) return null;
  const feeRevenue = await systemAccountId(tx, 'fee_revenue');
  const feeTransfer = await insertTransfer(tx, {
    type: 'fee',
    status: 'completed',
    amount: fee,
    from: withdrawal.from_account_id,
    to: feeRevenue,
    parent: withdrawal.id,
    actorUserId: withdrawal.initiated_by_user_id,
    note: `Withdrawal fee for transfer ${withdrawal.id}`,
    createdAt,
  });
  await postEntries(
    tx,
    feeTransfer.id,
    [
      { accountId: withdrawal.from_account_id, direction: 'debit', amount: fee, isWallet: true },
      { accountId: feeRevenue, direction: 'credit', amount: fee, isWallet: false },
    ],
    createdAt,
  );
  return feeTransfer;
}

function assertAmount(amount: number): void {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw errors.validation('amount must be a positive whole number of paise');
  }
}

/**
 * Top-up, peer transfer or withdrawal. Steps, all inside the caller's transaction:
 *   resolve accounts -> lock wallets (ascending id) -> validate -> re-check balance
 *   -> fraud rules -> insert transfer -> (if not held) ledger entries + balances + fee
 */
export async function createTransfer(tx: Tx, input: CreateTransferInput): Promise<TransferOutcome> {
  assertAmount(input.amount);

  // 1. Resolve both sides of the transfer.
  let from: number;
  let to: number;
  let payingWalletId: number | null; // the wallet whose money leaves (null for a top-up)
  let riskWalletId: number;
  switch (input.type) {
    case 'topup':
      if (!input.toWalletId) throw errors.validation('wallet is required');
      from = await systemAccountId(tx, 'cash_in');
      to = input.toWalletId;
      payingWalletId = null;
      riskWalletId = to;
      break;
    case 'withdrawal':
      if (!input.fromWalletId) throw errors.validation('wallet is required');
      from = input.fromWalletId;
      to = await systemAccountId(tx, 'cash_out');
      payingWalletId = from;
      riskWalletId = from;
      break;
    case 'p2p':
      if (!input.fromWalletId || !input.toWalletId) throw errors.validation('from_wallet_id and to_wallet_id are required');
      if (input.fromWalletId === input.toWalletId) throw errors.validation('cannot transfer to the same wallet');
      from = input.fromWalletId;
      to = input.toWalletId;
      payingWalletId = from;
      riskWalletId = from;
      break;
  }

  // 2. Lock every user wallet involved, in ascending id order.
  const walletIds = [from, to].filter((id) => id === input.fromWalletId || id === input.toWalletId);
  const wallets = await lockWallets(tx, walletIds);

  // 3. Validate ownership and status against the locked rows.
  if (input.actorUserId !== null) {
    const owned = wallets.get(input.type === 'topup' ? to : from)!;
    if (owned.user_id !== input.actorUserId) throw errors.forbidden('You can only move money from (or top up) your own wallet');
  }
  for (const w of wallets.values()) {
    if (w.status !== 'active') throw errors.notActive(w.id, w.status);
  }

  // 4. Re-read the balance while holding the lock. Nobody else can change it until we commit.
  const fee = input.type === 'withdrawal' ? await withdrawalFee(tx) : 0;
  if (payingWalletId !== null) {
    const balance = wallets.get(payingWalletId)!.balance;
    if (balance < input.amount + fee) throw errors.insufficientFunds(balance, input.amount + fee);
  }

  // 5. Fraud rules, still under the lock.
  const hits: RuleHit[] = await evaluateRules(tx, {
    type: input.type,
    walletId: riskWalletId,
    walletCreatedAt: wallets.get(riskWalletId)!.created_at,
    fromAccountId: from,
    toAccountId: to,
    amount: input.amount,
  });
  const held = hits.some((h) => h.action === 'hold');

  // 6. The transfer row. A held transfer moves no money: no entries, no balance change.
  const transfer = await insertTransfer(tx, {
    type: input.type,
    status: held ? 'held' : 'completed',
    amount: input.amount,
    from,
    to,
    actorUserId: input.actorUserId,
    note: input.note,
    createdAt: input.createdAt,
  });
  await recordFlags(tx, transfer.id, hits);

  // 7. Balanced ledger entries + stored balances (+ fee as its own transfer).
  let feeTransfer: TransferRow | null = null;
  if (!held) {
    await postEntries(
      tx,
      transfer.id,
      [
        { accountId: from, direction: 'debit', amount: input.amount, isWallet: wallets.has(from) },
        { accountId: to, direction: 'credit', amount: input.amount, isWallet: wallets.has(to) },
      ],
      input.createdAt,
    );
    if (input.type === 'withdrawal') feeTransfer = await chargeWithdrawalFee(tx, transfer, fee, input.createdAt);
  }

  return { transfer, feeTransfer, flags: hits.map((h) => ({ rule: h.code, action: h.action })) };
}

/** Admin releases a held transfer: lock it, lock wallets, re-check funds, then move the money. */
export async function releaseHeldTransfer(tx: Tx, transferId: number): Promise<TransferOutcome> {
  const { rows } = await tx.query<TransferRow>(
    `SELECT ${TRANSFER_COLUMNS} FROM transfers WHERE id = $1 FOR UPDATE`,
    [transferId],
  );
  const held = rows[0];
  if (!held) throw errors.notFound(`Transfer ${transferId}`);
  if (held.status !== 'held') throw errors.invalidState(`Transfer ${transferId} is ${held.status}, not held`);

  const { rows: kinds } = await tx.query<{ id: number; kind: string }>(
    `SELECT id, kind FROM accounts WHERE id = ANY ($1::bigint[])`,
    [[held.from_account_id, held.to_account_id]],
  );
  const walletIds = kinds.filter((k) => k.kind === 'user_wallet').map((k) => k.id);
  const wallets = await lockWallets(tx, walletIds);
  for (const w of wallets.values()) {
    if (w.status !== 'active') throw errors.notActive(w.id, w.status);
  }

  const fee = held.type === 'withdrawal' ? await withdrawalFee(tx) : 0;
  const payer = wallets.get(held.from_account_id);
  if (payer && payer.balance < held.amount + fee) throw errors.insufficientFunds(payer.balance, held.amount + fee);

  await postEntries(tx, held.id, [
    { accountId: held.from_account_id, direction: 'debit', amount: held.amount, isWallet: wallets.has(held.from_account_id) },
    { accountId: held.to_account_id, direction: 'credit', amount: held.amount, isWallet: wallets.has(held.to_account_id) },
  ]);
  const { rows: updated } = await tx.query<TransferRow>(
    `UPDATE transfers SET status = 'completed' WHERE id = $1 RETURNING ${TRANSFER_COLUMNS}`,
    [held.id],
  );
  const feeTransfer = held.type === 'withdrawal' ? await chargeWithdrawalFee(tx, updated[0], fee) : null;
  return { transfer: updated[0], feeTransfer, flags: [] };
}

/** Admin rejects a held transfer. No money ever moved, so there is nothing to undo. */
export async function rejectHeldTransfer(tx: Tx, transferId: number): Promise<TransferRow> {
  const { rows } = await tx.query<TransferRow>(
    `SELECT ${TRANSFER_COLUMNS} FROM transfers WHERE id = $1 FOR UPDATE`,
    [transferId],
  );
  if (!rows[0]) throw errors.notFound(`Transfer ${transferId}`);
  if (rows[0].status !== 'held') throw errors.invalidState(`Transfer ${transferId} is ${rows[0].status}, not held`);
  const { rows: updated } = await tx.query<TransferRow>(
    `UPDATE transfers SET status = 'rejected' WHERE id = $1 RETURNING ${TRANSFER_COLUMNS}`,
    [transferId],
  );
  return updated[0];
}

/**
 * Fixes a mistake without touching history: a new 'reversal' transfer whose entries mirror
 * the original's, and the original marked 'reversed'. reverses_transfer_id is UNIQUE, so a
 * transfer can be reversed at most once even if two admins click at the same time.
 */
export async function reverseTransfer(tx: Tx, transferId: number): Promise<TransferRow> {
  const { rows } = await tx.query<TransferRow>(
    `SELECT ${TRANSFER_COLUMNS} FROM transfers WHERE id = $1 FOR UPDATE`,
    [transferId],
  );
  const original = rows[0];
  if (!original) throw errors.notFound(`Transfer ${transferId}`);
  if (original.type === 'reversal') throw errors.invalidState('A reversal cannot itself be reversed');
  if (original.status !== 'completed') throw errors.invalidState(`Transfer ${transferId} is ${original.status}, not completed`);

  const { rows: lines } = await tx.query<{ account_id: number; direction: Direction; amount: number; kind: string }>(
    `SELECT e.account_id, e.direction, e.amount, a.kind
       FROM ledger_entries e JOIN accounts a ON a.id = e.account_id
      WHERE e.transfer_id = $1
      ORDER BY e.id`,
    [transferId],
  );
  const wallets = await lockWallets(
    tx,
    lines.filter((l) => l.kind === 'user_wallet').map((l) => l.account_id),
  );

  // Every original credit to a wallet becomes a debit; that wallet must still hold the money.
  const legs: Leg[] = lines.map((l) => ({
    accountId: l.account_id,
    direction: l.direction === 'debit' ? 'credit' : 'debit',
    amount: l.amount,
    isWallet: l.kind === 'user_wallet',
  }));
  const owedByWallet = new Map<number, number>();
  for (const leg of legs) {
    if (leg.isWallet && leg.direction === 'debit') owedByWallet.set(leg.accountId, (owedByWallet.get(leg.accountId) ?? 0) + leg.amount);
  }
  for (const [walletId, owed] of owedByWallet) {
    const balance = wallets.get(walletId)!.balance;
    if (balance < owed) throw errors.insufficientFunds(balance, owed);
  }

  const reversal = await insertTransfer(tx, {
    type: 'reversal',
    status: 'completed',
    amount: original.amount,
    from: original.to_account_id,
    to: original.from_account_id,
    reverses: original.id,
    actorUserId: null,
    note: `Reversal of transfer ${original.id}`,
  });
  await postEntries(tx, reversal.id, legs);
  await tx.query(`UPDATE transfers SET status = 'reversed' WHERE id = $1`, [original.id]);
  return reversal;
}

export async function getTransfer(tx: Tx, transferId: number): Promise<TransferRow | null> {
  const { rows } = await tx.query<TransferRow>(`SELECT ${TRANSFER_COLUMNS} FROM transfers WHERE id = $1`, [transferId]);
  return rows[0] ?? null;
}

export function transferDto(t: TransferRow) {
  return {
    id: t.id,
    type: t.type,
    status: t.status,
    amount: t.amount,
    from_account_id: t.from_account_id,
    to_account_id: t.to_account_id,
    reverses_transfer_id: t.reverses_transfer_id,
    parent_transfer_id: t.parent_transfer_id,
    note: t.note,
    created_at: t.created_at instanceof Date ? t.created_at.toISOString() : t.created_at,
  };
}

export function outcomeDto(o: TransferOutcome) {
  return {
    transfer: transferDto(o.transfer),
    fee_transfer: o.feeTransfer ? transferDto(o.feeTransfer) : null,
    flags: o.flags,
  };
}

export { AppError };
