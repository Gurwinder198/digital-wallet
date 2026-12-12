import type pg from 'pg';
import { errors } from '../errors.js';

export interface StatementEntry {
  entry_id: number;
  transfer_id: number;
  type: string;
  transfer_status: string;
  direction: 'debit' | 'credit';
  amount: number;
  balance_after: number | null;
  counterparty: { account_id: number; account_name: string; user_name: string | null };
  note: string | null;
  created_at: string;
}

// created_at is rendered with microseconds in UTC so a cursor round-trips exactly
// (a JS Date would cut it to milliseconds and skip or repeat rows).
const STATEMENT_SELECT = `
  SELECT e.id AS entry_id, e.transfer_id, t.type, t.status AS transfer_status, e.direction, e.amount,
         e.balance_after, t.note,
         to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
         ca.id AS cp_account_id, ca.name AS cp_account_name, cu.name AS cp_user_name
    FROM ledger_entries e
    JOIN transfers t ON t.id = e.transfer_id
    JOIN accounts ca ON ca.id = CASE WHEN t.from_account_id = e.account_id THEN t.to_account_id ELSE t.from_account_id END
    LEFT JOIN users cu ON cu.id = ca.user_id`;

function toEntry(r: any): StatementEntry {
  return {
    entry_id: r.entry_id,
    transfer_id: r.transfer_id,
    type: r.type,
    transfer_status: r.transfer_status,
    direction: r.direction,
    amount: r.amount,
    balance_after: r.balance_after,
    counterparty: { account_id: r.cp_account_id, account_name: r.cp_account_name, user_name: r.cp_user_name },
    note: r.note,
    created_at: r.created_at,
  };
}

export function encodeCursor(createdAt: string, id: number): string {
  return Buffer.from(`${createdAt}|${id}`).toString('base64url');
}

export function decodeCursor(cursor: string): { createdAt: string; id: number } {
  const [createdAt, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (!createdAt || !id || !/^\d+$/.test(id) || Number.isNaN(Date.parse(createdAt))) throw errors.validation('invalid cursor');
  return { createdAt, id: Number(id) };
}

/** Offset pagination, as the brief asks: ORDER BY created_at DESC, id DESC LIMIT .. OFFSET .. */
export async function statementByOffset(db: pg.Pool, walletId: number, limit: number, offset: number) {
  const { rows } = await db.query(
    `${STATEMENT_SELECT}
      WHERE e.account_id = $1
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT $2 OFFSET $3`,
    [walletId, limit, offset],
  );
  const entries = rows.map(toEntry);
  return {
    entries,
    pagination: { mode: 'offset', limit, offset, next_offset: entries.length === limit ? offset + limit : null },
  };
}

/** Keyset ("cursor") pagination on (created_at, id): cost no longer grows with page depth. */
export async function statementByCursor(db: pg.Pool, walletId: number, limit: number, cursor: string | null) {
  const params: unknown[] = [walletId, limit];
  let where = 'e.account_id = $1';
  if (cursor) {
    const c = decodeCursor(cursor);
    params.push(c.createdAt, c.id);
    where += ' AND (e.created_at, e.id) < ($3::timestamptz, $4::bigint)';
  }
  const { rows } = await db.query(
    `${STATEMENT_SELECT}
      WHERE ${where}
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT $2`,
    params,
  );
  const entries = rows.map(toEntry);
  const last = entries[entries.length - 1];
  return {
    entries,
    pagination: { mode: 'cursor', limit, next_cursor: entries.length === limit && last ? encodeCursor(last.created_at, last.entry_id) : null },
  };
}
