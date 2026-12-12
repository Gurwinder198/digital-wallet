-- 003_reconciliation.sql
-- Nightly job bookkeeping. The job reports problems; it never fixes them.

CREATE TABLE job_locks (
    job_name         TEXT PRIMARY KEY,
    last_started_at  TIMESTAMPTZ,
    last_finished_at TIMESTAMPTZ
);
INSERT INTO job_locks (job_name) VALUES ('reconciliation'), ('explain_flags'), ('cross_shard_recovery');

CREATE TABLE reconciliation_runs (
    id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    trigger         TEXT        NOT NULL CHECK (trigger IN ('schedule', 'manual', 'test')),
    started_at      TIMESTAMPTZ NOT NULL,
    finished_at     TIMESTAMPTZ,
    status          TEXT        NOT NULL CHECK (status IN ('passed', 'failed', 'error')),
    checks_run      INT         NOT NULL DEFAULT 0,
    problems_found  INT         NOT NULL DEFAULT 0,
    accounts_checked  BIGINT,
    transfers_checked BIGINT,
    entries_checked   BIGINT,
    error_message   TEXT
);

CREATE TABLE reconciliation_problems (
    id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    run_id       BIGINT NOT NULL REFERENCES reconciliation_runs (id),
    check_name   TEXT   NOT NULL,
    entity_type  TEXT   NOT NULL CHECK (entity_type IN ('ledger', 'transfer', 'account', 'ledger_entry')),
    entity_id    BIGINT,
    expected     BIGINT,
    actual       BIGINT,
    details      JSONB  NOT NULL DEFAULT '{}'
);
CREATE INDEX reconciliation_problems_run_idx ON reconciliation_problems (run_id);
