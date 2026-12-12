import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z, ZodError } from 'zod';
import { config } from './config.js';
import { setActor } from './db.js';
import { AppError, errorBody, errors } from './errors.js';
import { explainRecentFlags } from './jobs/explainFlags.js';
import { runReconciliation } from './jobs/reconciliation.js';
import { getLlmClient, type LlmClient } from './llm/client.js';
import { answerStatementQuestion } from './llm/statementQa.js';
import { runIdempotent, runIdempotentTwoPhase, type IdempotentResponse } from './services/idempotency.js';
import { statementByCursor, statementByOffset } from './services/statement.js';
import {
  createTransfer,
  getTransfer,
  outcomeDto,
  rejectHeldTransfer,
  releaseHeldTransfer,
  reverseTransfer,
  transferDto,
} from './services/transfers.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const Amount = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const Note = z.string().trim().max(280).optional().nullable();
const IdParam = z.object({ id: z.coerce.number().int().positive() });

const CreateUserBody = z
  .object({
    name: z.string().trim().min(1).max(120),
    email: z.string().trim().email().max(254),
    phone: z.string().trim().regex(/^\+?[0-9]{8,15}$/, 'phone must be 8-15 digits, optional leading +'),
    kyc_status: z.enum(['pending', 'verified', 'rejected']).optional(),
  })
  .strict();
const CreateWalletBody = z.object({ name: z.string().trim().min(1).max(60) }).strict();
const MoneyBody = z.object({ amount: Amount, note: Note }).strict();
const TransferBody = z
  .object({ from_wallet_id: z.number().int().positive(), to_wallet_id: z.number().int().positive(), amount: Amount, note: Note })
  .strict();
const ReasonBody = z.object({ reason: z.string().trim().min(1).max(500) }).strict();
const OptionalReasonBody = z.object({ reason: z.string().trim().max(500).optional() }).strict();
const AskBody = z.object({ question: z.string().trim().min(3).max(500) }).strict();
const EmptyBody = z.object({}).strict();
const StatementQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).max(10_000_000).optional(),
    cursor: z.string().max(200).optional(),
    paginate: z.enum(['offset', 'cursor']).optional(),
  })
  .strict();

declare module 'fastify' {
  interface FastifyRequest {
    idempotencyKey?: string;
  }
}

export interface AppDeps {
  pool: pg.Pool;
  llm?: LlmClient;
  logger?: boolean;
}

function parse<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, data: unknown): T {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    const msg = r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
    throw errors.validation(msg);
  }
  return r.data;
}

/** Simplified auth for this project: the gateway passes the authenticated user id in X-User-Id. */
function userIdOf(req: FastifyRequest): number {
  const raw = req.headers['x-user-id'];
  if (typeof raw !== 'string' || !/^[1-9][0-9]{0,15}$/.test(raw)) throw errors.unauthorized('X-User-Id header is required');
  return Number(raw);
}

function isAdmin(req: FastifyRequest): boolean {
  return req.headers['x-admin-key'] === config.adminKey;
}

function requireAdmin(req: FastifyRequest): void {
  if (!isAdmin(req)) throw errors.unauthorized('X-Admin-Key header is required');
}

function sendIdempotent(reply: FastifyReply, res: IdempotentResponse) {
  return reply
    .code(res.statusCode)
    .header('content-type', 'application/json; charset=utf-8')
    .header('idempotent-replayed', String(res.replayed))
    .send(res.payload);
}

export function buildApp({ pool, llm, logger = false }: AppDeps): FastifyInstance {
  const app = Fastify({
    logger,
    genReqId: () => randomUUID(),
    requestIdHeader: false,
  });
  const llmClient = () => llm ?? getLlmClient();

  app.addHook('onSend', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });

  // Every POST needs an Idempotency-Key (UUID). Checked before any handler runs.
  app.addHook('preHandler', async (req) => {
    if (req.method !== 'POST') return;
    const key = req.headers['idempotency-key'];
    if (key === undefined || key === '') {
      throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Every POST needs an Idempotency-Key header (a UUID)');
    }
    if (typeof key !== 'string' || !UUID_RE.test(key)) {
      throw new AppError(400, 'IDEMPOTENCY_KEY_INVALID', 'Idempotency-Key must be a UUID');
    }
    req.idempotencyKey = key.toLowerCase();
  });

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send(errorBody(err.code, err.message, req.id, err.extra));
    }
    if (err instanceof ZodError) {
      return reply.code(400).send(errorBody('VALIDATION_ERROR', err.message, req.id));
    }
    if (err.validation || err.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' || err.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' || err.statusCode === 400) {
      return reply.code(400).send(errorBody('VALIDATION_ERROR', err.message, req.id));
    }
    if (err.statusCode === 413 || err.statusCode === 415) {
      return reply.code(err.statusCode).send(errorBody('VALIDATION_ERROR', err.message, req.id));
    }
    req.log.error(err);
    if (!logger) console.error(`[${req.id}]`, err);
    return reply.code(500).send(errorBody('INTERNAL', 'Something went wrong. It is safe to retry with the same Idempotency-Key.', req.id));
  });

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send(errorBody('NOT_FOUND', `Route ${req.method} ${req.url} not found`, req.id));
  });

  const idem = (req: FastifyRequest, userId: number | null, body: unknown) => ({
    userId,
    key: req.idempotencyKey!,
    method: req.method,
    path: req.url.split('?')[0],
    body,
    requestId: req.id,
  });

  async function assertWalletAccess(req: FastifyRequest, walletId: number): Promise<{ id: number; user_id: number }> {
    const { rows } = await pool.query(
      `SELECT id, user_id, name, currency, balance, status, created_at FROM accounts WHERE id = $1 AND kind = 'user_wallet'`,
      [walletId],
    );
    if (!rows[0]) throw errors.notFound(`Wallet ${walletId}`);
    if (!isAdmin(req) && rows[0].user_id !== userIdOf(req)) throw errors.forbidden();
    return rows[0];
  }

  // ---------------------------------------------------------------- health
  app.get('/health', async () => {
    await pool.query('SELECT 1');
    return { status: 'ok' };
  });

  // ---------------------------------------------------------------- users & wallets
  app.post('/users', async (req, reply) => {
    const body = parse(CreateUserBody, req.body);
    const res = await runIdempotent(pool, idem(req, null, body), async (tx) => {
      try {
        const { rows } = await tx.query(
          `INSERT INTO users (name, email, phone, kyc_status) VALUES ($1, $2, $3, $4)
           RETURNING id, name, email, phone, kyc_status, created_at`,
          [body.name, body.email, body.phone, body.kyc_status ?? 'pending'],
        );
        const user = rows[0];
        const { rows: wallets } = await tx.query(
          `INSERT INTO accounts (kind, user_id, name, balance) VALUES ('user_wallet', $1, 'Main', 0)
           RETURNING id, name, currency, balance, status`,
          [user.id],
        );
        return { statusCode: 201, body: { user, wallets } };
      } catch (err: any) {
        if (err.code === '23505') throw new AppError(409, 'CONFLICT', 'A user with this email or phone already exists');
        throw err;
      }
    });
    return sendIdempotent(reply, res);
  });

  app.get('/users/:id', async (req) => {
    const { id } = parse(IdParam, req.params);
    if (!isAdmin(req) && userIdOf(req) !== id) throw errors.forbidden();
    const { rows } = await pool.query(`SELECT id, name, email, phone, kyc_status, created_at FROM users WHERE id = $1`, [id]);
    if (!rows[0]) throw errors.notFound(`User ${id}`);
    return rows[0];
  });

  app.get('/users/:id/wallets', async (req) => {
    const { id } = parse(IdParam, req.params);
    if (!isAdmin(req) && userIdOf(req) !== id) throw errors.forbidden();
    const { rows } = await pool.query(
      `SELECT id, name, currency, balance, status, created_at FROM accounts
        WHERE user_id = $1 AND kind = 'user_wallet' ORDER BY id`,
      [id],
    );
    return { wallets: rows };
  });

  app.post('/users/:id/wallets', async (req, reply) => {
    const { id } = parse(IdParam, req.params);
    const caller = userIdOf(req);
    if (caller !== id) throw errors.forbidden();
    const body = parse(CreateWalletBody, req.body);
    const res = await runIdempotent(pool, idem(req, caller, body), async (tx) => {
      try {
        const { rows } = await tx.query(
          `INSERT INTO accounts (kind, user_id, name, balance) VALUES ('user_wallet', $1, $2, 0)
           RETURNING id, user_id, name, currency, balance, status, created_at`,
          [id, body.name],
        );
        return { statusCode: 201, body: rows[0] };
      } catch (err: any) {
        if (err.code === '23505') throw new AppError(409, 'CONFLICT', `You already have a wallet named "${body.name}"`);
        throw err;
      }
    });
    return sendIdempotent(reply, res);
  });

  app.get('/wallets/:id', async (req) => {
    const { id } = parse(IdParam, req.params);
    return assertWalletAccess(req, id);
  });

  app.get('/wallets/:id/statement', async (req) => {
    const { id } = parse(IdParam, req.params);
    const q = parse(StatementQuery, req.query);
    await assertWalletAccess(req, id);
    if (q.cursor !== undefined || q.paginate === 'cursor') return statementByCursor(pool, id, q.limit, q.cursor ?? null);
    return statementByOffset(pool, id, q.limit, q.offset ?? 0);
  });

  // ---------------------------------------------------------------- money movement
  const transferStatus = (o: { transfer: { status: string } }) => (o.transfer.status === 'held' ? 202 : 201);

  app.post('/wallets/:id/topup', async (req, reply) => {
    const { id } = parse(IdParam, req.params);
    const caller = userIdOf(req);
    const body = parse(MoneyBody, req.body);
    const res = await runIdempotent(pool, idem(req, caller, body), async (tx) => {
      await setActor(tx, `user:${caller}`);
      const outcome = await createTransfer(tx, { type: 'topup', toWalletId: id, amount: body.amount, note: body.note, actorUserId: caller });
      return { statusCode: transferStatus(outcome), body: outcomeDto(outcome) };
    });
    return sendIdempotent(reply, res);
  });

  app.post('/wallets/:id/withdraw', async (req, reply) => {
    const { id } = parse(IdParam, req.params);
    const caller = userIdOf(req);
    const body = parse(MoneyBody, req.body);
    const res = await runIdempotent(pool, idem(req, caller, body), async (tx) => {
      await setActor(tx, `user:${caller}`);
      const outcome = await createTransfer(tx, { type: 'withdrawal', fromWalletId: id, amount: body.amount, note: body.note, actorUserId: caller });
      return { statusCode: transferStatus(outcome), body: outcomeDto(outcome) };
    });
    return sendIdempotent(reply, res);
  });

  app.post('/transfers', async (req, reply) => {
    const caller = userIdOf(req);
    const body = parse(TransferBody, req.body);
    const res = await runIdempotent(pool, idem(req, caller, body), async (tx) => {
      await setActor(tx, `user:${caller}`);
      const outcome = await createTransfer(tx, {
        type: 'p2p',
        fromWalletId: body.from_wallet_id,
        toWalletId: body.to_wallet_id,
        amount: body.amount,
        note: body.note,
        actorUserId: caller,
      });
      return { statusCode: transferStatus(outcome), body: outcomeDto(outcome) };
    });
    return sendIdempotent(reply, res);
  });

  app.get('/transfers/:id', async (req) => {
    const { id } = parse(IdParam, req.params);
    const admin = isAdmin(req);
    const caller = admin ? null : userIdOf(req);
    const t = await getTransfer(pool as any, id);
    if (!t) throw errors.notFound(`Transfer ${id}`);
    if (!admin) {
      const { rows } = await pool.query(`SELECT 1 FROM accounts WHERE id = ANY ($1::bigint[]) AND user_id = $2`, [
        [t.from_account_id, t.to_account_id],
        caller,
      ]);
      if (!rows.length) throw errors.notFound(`Transfer ${id}`); // do not reveal other users' transfers exist
    }
    const [entries, flags, history] = await Promise.all([
      pool.query(`SELECT id, account_id, direction, amount, created_at FROM ledger_entries WHERE transfer_id = $1 ORDER BY id`, [id]),
      pool.query(
        `SELECT r.code AS rule, f.action, f.details, f.llm_label, f.llm_explanation, f.created_at
           FROM risk_flags f JOIN risk_rules r ON r.id = f.rule_id WHERE f.transfer_id = $1 ORDER BY f.id`,
        [id],
      ),
      pool.query(
        `SELECT old_status, new_status, changed_by, reason, changed_at FROM transfer_status_history
          WHERE transfer_id = $1 ORDER BY changed_at, id`,
        [id],
      ),
    ]);
    return {
      transfer: transferDto(t),
      entries: admin ? entries.rows : entries.rows.filter((e) => e.account_id === t.from_account_id || e.account_id === t.to_account_id),
      flags: admin ? flags.rows : flags.rows.map((f) => ({ rule: f.rule, action: f.action })),
      status_history: history.rows,
    };
  });

  // ---------------------------------------------------------------- statement Q&A
  app.post('/users/:id/statement/ask', async (req, reply) => {
    const { id } = parse(IdParam, req.params);
    const caller = userIdOf(req);
    if (caller !== id) throw errors.forbidden('You can only ask about your own statement');
    const body = parse(AskBody, req.body);
    const res = await runIdempotentTwoPhase(pool, idem(req, caller, body), async () => {
      const answer = await answerStatementQuestion(pool, llmClient(), caller, body.question);
      return { statusCode: 200, body: { question: body.question, ...answer } };
    });
    return sendIdempotent(reply, res);
  });

  // ---------------------------------------------------------------- admin
  app.get('/admin/transfers/held', async (req) => {
    requireAdmin(req);
    const { rows } = await pool.query(
      `SELECT t.id, t.type, t.amount, t.from_account_id, t.to_account_id, t.note, t.created_at,
              coalesce(json_agg(json_build_object('rule', r.code, 'action', f.action, 'details', f.details,
                                                  'llm_label', f.llm_label, 'llm_explanation', f.llm_explanation)
                                ORDER BY f.id) FILTER (WHERE f.id IS NOT NULL), '[]') AS flags
         FROM transfers t
         LEFT JOIN risk_flags f ON f.transfer_id = t.id
         LEFT JOIN risk_rules r ON r.id = f.rule_id
        WHERE t.status = 'held'
        GROUP BY t.id
        ORDER BY t.created_at`,
    );
    return { transfers: rows };
  });

  app.post('/admin/transfers/:id/release', async (req, reply) => {
    requireAdmin(req);
    const { id } = parse(IdParam, req.params);
    const body = parse(OptionalReasonBody, req.body);
    const res = await runIdempotent(pool, idem(req, null, { ...body, transfer_id: id }), async (tx) => {
      await setActor(tx, 'admin', body.reason ?? 'released after review');
      return { statusCode: 200, body: outcomeDto(await releaseHeldTransfer(tx, id)) };
    });
    return sendIdempotent(reply, res);
  });

  app.post('/admin/transfers/:id/reject', async (req, reply) => {
    requireAdmin(req);
    const { id } = parse(IdParam, req.params);
    const body = parse(OptionalReasonBody, req.body);
    const res = await runIdempotent(pool, idem(req, null, { ...body, transfer_id: id }), async (tx) => {
      await setActor(tx, 'admin', body.reason ?? 'rejected after review');
      return { statusCode: 200, body: { transfer: transferDto(await rejectHeldTransfer(tx, id)) } };
    });
    return sendIdempotent(reply, res);
  });

  app.post('/admin/transfers/:id/reverse', async (req, reply) => {
    requireAdmin(req);
    const { id } = parse(IdParam, req.params);
    const body = parse(ReasonBody, req.body);
    const res = await runIdempotent(pool, idem(req, null, { ...body, transfer_id: id }), async (tx) => {
      await setActor(tx, 'admin', body.reason);
      return { statusCode: 201, body: { reversal: transferDto(await reverseTransfer(tx, id)) } };
    });
    return sendIdempotent(reply, res);
  });

  app.post('/admin/reconciliation/run', async (req, reply) => {
    requireAdmin(req);
    const body = parse(EmptyBody, req.body);
    const res = await runIdempotentTwoPhase(pool, idem(req, null, body), async () => {
      const r = await runReconciliation(pool, 'manual');
      return {
        statusCode: 200,
        body: {
          run_id: r.runId,
          status: r.status,
          started_at: r.startedAt.toISOString(),
          finished_at: r.finishedAt.toISOString(),
          checks_run: r.checksRun,
          problems_found: r.problems.length,
          problems: r.problems,
        },
      };
    });
    return sendIdempotent(reply, res);
  });

  app.get('/admin/reconciliation/runs/:id', async (req) => {
    requireAdmin(req);
    const { id } = parse(IdParam, req.params);
    const { rows } = await pool.query(`SELECT * FROM reconciliation_runs WHERE id = $1`, [id]);
    if (!rows[0]) throw errors.notFound(`Reconciliation run ${id}`);
    const { rows: problems } = await pool.query(
      `SELECT check_name, entity_type, entity_id, expected, actual, details FROM reconciliation_problems WHERE run_id = $1 ORDER BY id`,
      [id],
    );
    return { run: rows[0], problems };
  });

  app.post('/admin/risk-flags/explain', async (req, reply) => {
    requireAdmin(req);
    const body = parse(EmptyBody, req.body);
    const res = await runIdempotentTwoPhase(pool, idem(req, null, body), async () => ({
      statusCode: 200,
      body: await explainRecentFlags(pool, llmClient()),
    }));
    return sendIdempotent(reply, res);
  });

  app.get('/admin/risk-rules', async (req) => {
    requireAdmin(req);
    const { rows } = await pool.query(`SELECT * FROM risk_rules ORDER BY id`);
    return { rules: rows };
  });

  return app;
}
