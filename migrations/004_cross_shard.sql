-- 004_cross_shard.sql
-- Tables used only by the sharding stretch milestone. Every shard runs the same
-- migrations, so every shard has them.

-- Source side of a cross-shard transfer (a saga / outbox row). Lives on the sender's shard,
-- written in the same transaction that debits the sender.
CREATE TABLE cross_shard_transfers (
    saga_id              UUID PRIMARY KEY,
    from_account_id      BIGINT NOT NULL REFERENCES accounts (id),
    to_shard             TEXT   NOT NULL,
    to_account_id        BIGINT NOT NULL,             -- lives on another shard: no FK possible
    amount               BIGINT NOT NULL CHECK (amount > 0),
    debit_transfer_id    BIGINT NOT NULL REFERENCES transfers (id),
    status               TEXT   NOT NULL CHECK (status IN ('debited', 'completed', 'refunded')),
    attempts             INT    NOT NULL DEFAULT 0,
    last_error           TEXT,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX cross_shard_transfers_pending_idx ON cross_shard_transfers (created_at) WHERE status = 'debited';

-- Destination side. The primary key on saga_id makes the credit step idempotent:
-- re-driving the saga can never credit twice.
CREATE TABLE cross_shard_receipts (
    saga_id             UUID PRIMARY KEY,
    from_shard          TEXT   NOT NULL,
    from_account_id     BIGINT NOT NULL,
    to_account_id       BIGINT NOT NULL REFERENCES accounts (id),
    amount              BIGINT NOT NULL CHECK (amount > 0),
    credit_transfer_id  BIGINT REFERENCES transfers (id),
    outcome             TEXT   NOT NULL CHECK (outcome IN ('credited', 'rejected')),
    reason              TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
