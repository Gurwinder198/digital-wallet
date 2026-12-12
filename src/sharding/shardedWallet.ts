/**
 * Stretch milestone: the wallet split across several PostgreSQL shards.
 *
 * Routing: every user lives on exactly one shard, chosen by consistent hashing of the user
 * id. All of that user's wallets live with them, so a user's balance, statement, Q&A and
 * every same-shard transfer stay single-database transactions with the same locking as the
 * unsharded code (they call the very same createTransfer).
 *
 * IDs: user and wallet ids come from a global, time-ordered generator so they never collide
 * across shards and can be routed before the row exists. A wallet is addressed as
 * { userId, walletId }: the userId says which shard to ask.
 *
 * Cross-shard transfers cannot use one ACID transaction, so they run as a saga through a
 * per-shard 'interchange' system account:
 *   1. Sender's shard, one transaction: lock + check the sender, debit sender -> credit
 *      interchange, and write a cross_shard_transfers row (status 'debited'). Money is now
 *      "in transit" and visible as the interchange account's balance.
 *   2. Receiver's shard, one transaction: INSERT the saga id into cross_shard_receipts
 *      (primary key, so a re-drive can never credit twice), then debit interchange -> credit
 *      the receiver. If the receiver cannot accept (closed, missing) the receipt says 'rejected'.
 *   3. Sender's shard: mark the saga 'completed', or, if rejected, refund the sender with a
 *      reversal and mark it 'refunded'.
 * A crash between steps leaves the saga 'debited'; resumePendingSagas() re-drives steps 2-3
 * and is safe to run any number of times. Across all shards, the sum of interchange
 * balances always equals the money in transit (checkGlobalBooks).
 */
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { setActor, type Tx } from '../db.js';
import { errors } from '../errors.js';
import {
  createTransfer,
  insertTransfer,
  lockWallets,
  postEntries,
  reverseTransfer,
  systemAccountId,
  type TransferOutcome,
} from '../services/transfers.js';
import { HashRing } from './hashRing.js';

export interface WalletRef {
  userId: number;
  walletId: number;
}

/** Time-ordered 53-bit ids: milliseconds * 1024 + a per-millisecond counter. */
export class IdGenerator {
  private lastMs = 0;
  private counter = 0;
  next(): number {
    let now = Date.now();
    if (now === this.lastMs) {
      this.counter++;
      if (this.counter >= 1024) {
        while (Date.now() === now) { /* wait for the next millisecond */ }
        now = Date.now();
        this.counter = 0;
      }
    } else {
      this.counter = 0;
    }
    this.lastMs = now;
    return now * 1024 + this.counter;
  }
}

async function inTx<T>(pool: pg.Pool, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await setActor(tx, 'sharded-wallet');
    const r = await fn(tx);
    await tx.query('COMMIT');
    return r;
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    tx.release();
  }
}

export type CrossShardResult =
  | { kind: 'same_shard'; shard: string; outcome: TransferOutcome }
  | { kind: 'cross_shard'; sagaId: string; fromShard: string; toShard: string; status: 'completed' | 'refunded' };

export class ShardedWallet {
  readonly ids = new IdGenerator();

  constructor(
    private readonly shards: Record<string, pg.Pool>,
    readonly ring: HashRing = new HashRing(Object.keys(shards)),
  ) {}

  shardOf(userId: number): string {
    return this.ring.nodeFor(`user:${userId}`);
  }

  pool(shard: string): pg.Pool {
    const p = this.shards[shard];
    if (!p) throw new Error(`unknown shard ${shard}`);
    return p;
  }

  async createUser(name: string, email: string, phone: string): Promise<WalletRef & { shard: string }> {
    const userId = this.ids.next();
    const walletId = this.ids.next();
    const shard = this.shardOf(userId);
    await inTx(this.pool(shard), async (tx) => {
      await tx.query(
        `INSERT INTO users (id, name, email, phone, kyc_status) OVERRIDING SYSTEM VALUE VALUES ($1, $2, $3, $4, 'verified')`,
        [userId, name, email, phone],
      );
      await tx.query(`INSERT INTO accounts (id, kind, user_id, name, balance) VALUES ($1, 'user_wallet', $2, 'Main', 0)`, [walletId, userId]);
    });
    return { userId, walletId, shard };
  }

  async balance(ref: WalletRef): Promise<number> {
    const { rows } = await this.pool(this.shardOf(ref.userId)).query(`SELECT balance FROM accounts WHERE id = $1 AND user_id = $2`, [
      ref.walletId,
      ref.userId,
    ]);
    if (!rows[0]) throw errors.notFound(`Wallet ${ref.walletId}`);
    return rows[0].balance;
  }

  async topup(ref: WalletRef, amount: number): Promise<TransferOutcome> {
    return inTx(this.pool(this.shardOf(ref.userId)), (tx) =>
      createTransfer(tx, { type: 'topup', toWalletId: ref.walletId, amount, actorUserId: ref.userId }),
    );
  }

  /** `failAfterDebit` simulates a crash after step 1 (tests only). */
  async transfer(from: WalletRef, to: WalletRef, amount: number, opts: { failAfterDebit?: boolean } = {}): Promise<CrossShardResult> {
    const fromShard = this.shardOf(from.userId);
    const toShard = this.shardOf(to.userId);
    if (fromShard === toShard) {
      const outcome = await inTx(this.pool(fromShard), (tx) =>
        createTransfer(tx, { type: 'p2p', fromWalletId: from.walletId, toWalletId: to.walletId, amount, actorUserId: from.userId }),
      );
      return { kind: 'same_shard', shard: fromShard, outcome };
    }

    const sagaId = randomUUID();
    // Step 1: debit the sender into interchange, and record the saga, atomically.
    await inTx(this.pool(fromShard), async (tx) => {
      const wallets = await lockWallets(tx, [from.walletId]);
      const w = wallets.get(from.walletId)!;
      if (w.user_id !== from.userId) throw errors.forbidden();
      if (w.status !== 'active') throw errors.notActive(w.id, w.status);
      if (w.balance < amount) throw errors.insufficientFunds(w.balance, amount);
      const interchange = await systemAccountId(tx, 'interchange');
      const debit = await insertTransfer(tx, {
        type: 'p2p', status: 'completed', amount, from: from.walletId, to: interchange, actorUserId: from.userId,
        note: `cross-shard ${sagaId} to ${toShard}`,
      });
      await postEntries(tx, debit.id, [
        { accountId: from.walletId, direction: 'debit', amount, isWallet: true },
        { accountId: interchange, direction: 'credit', amount, isWallet: false },
      ]);
      await tx.query(
        `INSERT INTO cross_shard_transfers (saga_id, from_account_id, to_shard, to_account_id, amount, debit_transfer_id, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'debited')`,
        [sagaId, from.walletId, toShard, to.walletId, amount, debit.id],
      );
    });
    if (opts.failAfterDebit) throw new Error(`simulated crash after debit (saga ${sagaId})`);

    const status = await this.finishSaga(fromShard, sagaId);
    return { kind: 'cross_shard', sagaId, fromShard, toShard, status };
  }

  /** Steps 2 and 3 for one saga. Idempotent: safe to call again after any crash. */
  private async finishSaga(fromShard: string, sagaId: string): Promise<'completed' | 'refunded'> {
    const { rows } = await this.pool(fromShard).query(`SELECT * FROM cross_shard_transfers WHERE saga_id = $1`, [sagaId]);
    const saga = rows[0];
    if (!saga) throw new Error(`saga ${sagaId} not found on ${fromShard}`);
    if (saga.status !== 'debited') return saga.status;

    // Step 2: credit on the receiver's shard, at most once per saga id.
    const outcome = await inTx(this.pool(saga.to_shard), async (tx) => {
      // Lock the receiver FIRST. The receipt INSERT below has a foreign key to accounts, which
      // takes a FOR KEY SHARE lock on the wallet row; taking FOR UPDATE after that would let two
      // concurrent sagas each hold KEY SHARE and wait on each other's upgrade (a deadlock we hit).
      const { rows: found } = await tx.query<{ id: number; kind: string; status: string }>(
        `SELECT id, kind, status FROM accounts WHERE id = $1 FOR UPDATE`,
        [saga.to_account_id],
      );
      const w = found[0];
      if (!w || w.kind !== 'user_wallet') return 'rejected'; // nothing can be credited, now or on any re-drive

      const claimed = await tx.query(
        `INSERT INTO cross_shard_receipts (saga_id, from_shard, from_account_id, to_account_id, amount, outcome)
         VALUES ($1, $2, $3, $4, $5, 'credited')
         ON CONFLICT (saga_id) DO NOTHING
         RETURNING saga_id`,
        [sagaId, fromShard, saga.from_account_id, saga.to_account_id, saga.amount],
      );
      if (claimed.rowCount === 0) {
        const existing = await tx.query(`SELECT outcome FROM cross_shard_receipts WHERE saga_id = $1`, [sagaId]);
        return existing.rows[0].outcome as 'credited' | 'rejected';
      }
      if (w.status !== 'active') {
        await tx.query(`UPDATE cross_shard_receipts SET outcome = 'rejected', reason = $2 WHERE saga_id = $1`, [sagaId, `wallet ${w.status}`]);
        return 'rejected';
      }
      const interchange = await systemAccountId(tx, 'interchange');
      const credit = await insertTransfer(tx, {
        type: 'p2p', status: 'completed', amount: saga.amount, from: interchange, to: saga.to_account_id, actorUserId: null,
        note: `cross-shard ${sagaId} from ${fromShard}`,
      });
      await postEntries(tx, credit.id, [
        { accountId: interchange, direction: 'debit', amount: saga.amount, isWallet: false },
        { accountId: saga.to_account_id, direction: 'credit', amount: saga.amount, isWallet: true },
      ]);
      await tx.query(`UPDATE cross_shard_receipts SET credit_transfer_id = $2 WHERE saga_id = $1`, [sagaId, credit.id]);
      return 'credited';
    });

    // Step 3: settle on the sender's shard. The row lock + status check make this run once.
    return inTx(this.pool(fromShard), async (tx) => {
      const { rows: locked } = await tx.query(`SELECT status, debit_transfer_id FROM cross_shard_transfers WHERE saga_id = $1 FOR UPDATE`, [sagaId]);
      if (locked[0].status !== 'debited') return locked[0].status;
      if (outcome === 'credited') {
        await tx.query(`UPDATE cross_shard_transfers SET status = 'completed', updated_at = now() WHERE saga_id = $1`, [sagaId]);
        return 'completed';
      }
      await reverseTransfer(tx, locked[0].debit_transfer_id);
      await tx.query(`UPDATE cross_shard_transfers SET status = 'refunded', updated_at = now() WHERE saga_id = $1`, [sagaId]);
      return 'refunded';
    });
  }

  /** Recovery job: re-drive every saga stuck in 'debited' on every shard. */
  async resumePendingSagas(): Promise<number> {
    let resumed = 0;
    for (const shard of Object.keys(this.shards)) {
      const { rows } = await this.pool(shard).query(`SELECT saga_id FROM cross_shard_transfers WHERE status = 'debited' ORDER BY created_at`);
      for (const r of rows) {
        await this.finishSaga(shard, r.saga_id);
        resumed++;
      }
    }
    return resumed;
  }

  /**
   * Cross-shard reconciliation: every shard's own books must balance, and the interchange
   * accounts across all shards must sum to exactly the money still in transit.
   */
  async checkGlobalBooks(): Promise<{ balanced: boolean; interchangeTotal: number; inTransit: number; perShard: Record<string, { debits: number; credits: number }> }> {
    let interchangeTotal = 0;
    let inTransit = 0;
    const perShard: Record<string, { debits: number; credits: number }> = {};
    for (const [name, pool] of Object.entries(this.shards)) {
      const t = (
        await pool.query(`SELECT coalesce(sum(amount) FILTER (WHERE direction = 'debit'), 0)::bigint AS debits,
                                 coalesce(sum(amount) FILTER (WHERE direction = 'credit'), 0)::bigint AS credits FROM ledger_entries`)
      ).rows[0];
      perShard[name] = t;
      interchangeTotal += (
        await pool.query(`SELECT coalesce(sum(CASE WHEN e.direction = 'credit' THEN e.amount ELSE -e.amount END), 0)::bigint AS b
                            FROM ledger_entries e JOIN accounts a ON a.id = e.account_id WHERE a.system_code = 'interchange'`)
      ).rows[0].b;
      inTransit += (await pool.query(`SELECT coalesce(sum(amount), 0)::bigint AS s FROM cross_shard_transfers WHERE status = 'debited'`)).rows[0].s;
    }
    const balanced = Object.values(perShard).every((s) => s.debits === s.credits) && interchangeTotal === inTransit;
    return { balanced, interchangeTotal, inTransit, perShard };
  }
}
