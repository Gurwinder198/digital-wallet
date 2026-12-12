# API reference

Base URL: `http://localhost:3000`. All amounts are **integers in paise** (₹1 = 100). All bodies are JSON.

## Headers

| Header | When | Meaning |
|---|---|---|
| `Idempotency-Key: <uuid>` | **every POST** (missing → 400 `IDEMPOTENCY_KEY_REQUIRED`, not a UUID → 400 `IDEMPOTENCY_KEY_INVALID`) | Same key + same body replays the first response; same key + different body → 422 |
| `X-User-Id: <id>` | user endpoints | The authenticated user. In production an API gateway would set this from a verified token; see README, assumptions. |
| `X-Admin-Key: <key>` | `/admin/*` (and admin reads) | Shared admin secret from `ADMIN_KEY` (default `dev-admin-key`) |
| `Idempotent-Replayed: true\|false` | response to every POST | `true` when the body is a saved replay |
| `X-Request-Id` | every response | Also inside every error body as `request_id` |

## Endpoints

| Method | Path | Who | Body | Success |
|---|---|---|---|---|
| GET | `/health` | anyone | | 200 |
| POST | `/users` | anyone | `{name, email, phone, kyc_status?}` | 201 `{user, wallets:[Main]}` |
| GET | `/users/:id` | self / admin | | 200 |
| GET | `/users/:id/wallets` | self / admin | | 200 |
| POST | `/users/:id/wallets` | self | `{name}` | 201 wallet |
| GET | `/wallets/:id` | owner / admin | | 200 `{id, user_id, name, currency, balance, status}` |
| GET | `/wallets/:id/statement` | owner / admin | query `limit` (1–100, default 20) and `offset`, **or** `paginate=cursor` / `cursor=…` | 200 `{entries, pagination}`, newest first |
| POST | `/wallets/:id/topup` | owner | `{amount, note?}` | 201 (202 if held) |
| POST | `/wallets/:id/withdraw` | owner | `{amount, note?}` | 201 with `fee_transfer` (202 if held) |
| POST | `/transfers` | owner of `from_wallet_id` | `{from_wallet_id, to_wallet_id, amount, note?}` | 201 completed, **202 held** |
| GET | `/transfers/:id` | a participant / admin | | 200 `{transfer, entries, flags, status_history}` |
| POST | `/users/:id/statement/ask` | self | `{question}` | 200 `{supported, answer, value, unit, transfer_ids, interpreted_as}` |
| GET | `/admin/transfers/held` | admin | | 200 review queue with flags and LLM explanations |
| POST | `/admin/transfers/:id/release` | admin | `{reason?}` | 200 (422 if the payer no longer has the funds) |
| POST | `/admin/transfers/:id/reject` | admin | `{reason?}` | 200 |
| POST | `/admin/transfers/:id/reverse` | admin | `{reason}` | 201 `{reversal}` |
| POST | `/admin/reconciliation/run` | admin | `{}` | 200 run report (409 `JOB_ALREADY_RUNNING`) |
| GET | `/admin/reconciliation/runs/:id` | admin | | 200 `{run, problems}` |
| POST | `/admin/risk-flags/explain` | admin | `{}` | 200 run the nightly LLM explanation step now |
| GET | `/admin/risk-rules` | admin | | 200 |

Transfer response shape (`POST /transfers`, top-up, withdraw):

```json
{
  "transfer": { "id": 17, "type": "p2p", "status": "completed", "amount": 50000,
                "from_account_id": 5, "to_account_id": 6, "reverses_transfer_id": null,
                "parent_transfer_id": null, "note": "dinner", "created_at": "2026-12-12T14:13:03.869Z" },
  "fee_transfer": null,
  "flags": [ { "rule": "new_wallet_large", "action": "flag" } ]
}
```

## Errors

One shape everywhere:

```json
{ "code": "INSUFFICIENT_FUNDS", "message": "Balance 1000 paise is less than the 5000 paise required", "request_id": "6f1c…" }
```

| HTTP | code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | bad body, query or path; unknown fields are rejected |
| 400 | `IDEMPOTENCY_KEY_REQUIRED` / `IDEMPOTENCY_KEY_INVALID` | POST without a UUID key |
| 401 | `UNAUTHORIZED` | missing `X-User-Id` / `X-Admin-Key` |
| 403 | `FORBIDDEN` | not your wallet or user |
| 404 | `NOT_FOUND` | unknown id (also for other users' transfers, so they are not revealed) |
| 409 | `CONFLICT` | duplicate email, phone or wallet name |
| 409 | `INVALID_STATE` | release/reject a non-held transfer; reverse a non-completed one |
| 409 | `IDEMPOTENCY_KEY_IN_PROGRESS` | a twin request is still running (statement Q&A and reconciliation only) |
| 409 | `JOB_ALREADY_RUNNING` | reconciliation is already running |
| 422 | `IDEMPOTENCY_KEY_MISMATCH` | key reused with a different body |
| 422 | `INSUFFICIENT_FUNDS` | not enough money, checked under the row lock |
| 422 | `ACCOUNT_NOT_ACTIVE` / `INVALID_ACCOUNT` | frozen/closed wallet; a system account used as a wallet |
| 503 | `LLM_UNAVAILABLE` | the LLM provider failed (the key is released, so retry with the same key) |
| 500 | `INTERNAL` | unexpected; nothing was saved, so retry with the same key |

## How idempotent replies work

| Situation | Response |
|---|---|
| New key | The request runs; the status and exact body are saved with the key in the **same transaction** as the money movement |
| Same key, same body, first request finished | The saved status code and body, **byte for byte**, with `Idempotent-Replayed: true`. This includes saved business errors such as `INSUFFICIENT_FUNDS` |
| Same key, same body, first request still running | The duplicate's `INSERT` waits on the unique index until the first commits, then replays it. (Two-phase endpoints answer 409 instead.) |
| Same key, different body | 422 `IDEMPOTENCY_KEY_MISMATCH`; nothing runs |
| No key | 400 `IDEMPOTENCY_KEY_REQUIRED` |
| First request crashed (500) | Nothing was committed, key included; the retry runs fresh |

"Same body" means the SHA-256 of the method, path and canonical JSON body (keys sorted), so `{"a":1,"b":2}` and `{"b":2,"a":1}` are the same request.

## curl examples

```bash
# create a user (gets a Main wallet)
curl -s localhost:3000/users -H 'content-type: application/json' -H "Idempotency-Key: $(uuidgen)" \
  -d '{"name":"Asha Menon","email":"asha@example.com","phone":"+919800000001"}'

# top up Rs 2,000
curl -s localhost:3000/wallets/5/topup -H 'content-type: application/json' -H 'X-User-Id: 1' \
  -H "Idempotency-Key: $(uuidgen)" -d '{"amount":200000}'

# send Rs 500 (retry this exact command with the same key: one transfer, same response)
KEY=$(uuidgen)
curl -s localhost:3000/transfers -H 'content-type: application/json' -H 'X-User-Id: 1' \
  -H "Idempotency-Key: $KEY" -d '{"from_wallet_id":5,"to_wallet_id":6,"amount":50000,"note":"dinner"}'

# ask about the statement
curl -s localhost:3000/users/1/statement/ask -H 'content-type: application/json' -H 'X-User-Id: 1' \
  -H "Idempotency-Key: $(uuidgen)" -d '{"question":"How much did I send to Rahul this month?"}'
```

On Windows PowerShell, use `curl.exe` and `[guid]::NewGuid()` in place of `uuidgen`, or just run the demo script: `docker compose exec api node dist/scripts/demo.js`.
