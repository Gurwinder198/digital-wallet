export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'IDEMPOTENCY_KEY_REQUIRED'
  | 'IDEMPOTENCY_KEY_INVALID'
  | 'IDEMPOTENCY_KEY_MISMATCH'
  | 'IDEMPOTENCY_KEY_IN_PROGRESS'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INSUFFICIENT_FUNDS'
  | 'ACCOUNT_NOT_ACTIVE'
  | 'INVALID_ACCOUNT'
  | 'INVALID_STATE'
  | 'UNSUPPORTED_QUESTION'
  | 'JOB_ALREADY_RUNNING'
  | 'LLM_UNAVAILABLE'
  | 'INTERNAL';

/** A business error: expected, safe to show the client, and safe to save as an idempotent response. */
export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: ErrorCode,
    message: string,
    public readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const errors = {
  validation: (msg: string) => new AppError(400, 'VALIDATION_ERROR', msg),
  unauthorized: (msg = 'Missing or invalid credentials') => new AppError(401, 'UNAUTHORIZED', msg),
  forbidden: (msg = 'You do not have access to this resource') => new AppError(403, 'FORBIDDEN', msg),
  notFound: (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`),
  insufficientFunds: (balance: number, required: number) =>
    new AppError(422, 'INSUFFICIENT_FUNDS', `Balance ${balance} paise is less than the ${required} paise required`),
  notActive: (accountId: number, status: string) =>
    new AppError(422, 'ACCOUNT_NOT_ACTIVE', `Account ${accountId} is ${status}`),
  invalidAccount: (msg: string) => new AppError(422, 'INVALID_ACCOUNT', msg),
  invalidState: (msg: string) => new AppError(409, 'INVALID_STATE', msg),
};

export function errorBody(code: ErrorCode, message: string, requestId: string, extra?: Record<string, unknown>) {
  return { code, message, request_id: requestId, ...(extra ?? {}) };
}
