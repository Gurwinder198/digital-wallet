-- 002_risk.sql
-- Fraud rules live in the database so thresholds change without a deploy.

CREATE TABLE risk_rules (
    id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    code             TEXT    NOT NULL UNIQUE,
    description      TEXT    NOT NULL,
    action           TEXT    NOT NULL CHECK (action IN ('hold', 'flag')),
    applies_to       TEXT[]  NOT NULL CHECK (applies_to <@ ARRAY['topup', 'p2p', 'withdrawal']::TEXT[]),
    amount_threshold BIGINT  CHECK (amount_threshold > 0),
    count_threshold  INT     CHECK (count_threshold > 0),
    window_seconds   INT     CHECK (window_seconds > 0),
    enabled          BOOLEAN NOT NULL DEFAULT true,
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO risk_rules (code, description, action, applies_to, amount_threshold, count_threshold, window_seconds) VALUES
    ('large_amount',
     'Single transfer above the amount threshold',
     'hold', ARRAY['p2p', 'withdrawal'], 5000000, NULL, NULL),            -- > Rs 50,000
    ('daily_outflow_limit',
     'Money sent out of a wallet in the window (including this transfer) above the threshold',
     'hold', ARRAY['p2p', 'withdrawal'], 10000000, NULL, 86400),          -- > Rs 1,00,000 per 24h
    ('velocity',
     'More than count_threshold outgoing transfers from one wallet in the window',
     'flag', ARRAY['p2p', 'withdrawal'], NULL, 10, 60),                    -- > 10 per minute
    ('new_payee_large',
     'First ever transfer to this payee and amount above the threshold',
     'flag', ARRAY['p2p'], 1000000, NULL, NULL),                           -- > Rs 10,000
    ('new_wallet_large',
     'Wallet younger than the window sending more than the threshold',
     'flag', ARRAY['p2p', 'withdrawal'], 500000, NULL, 86400),             -- > Rs 5,000 in first 24h
    ('large_topup',
     'Top-up above the amount threshold',
     'flag', ARRAY['topup'], 20000000, NULL, NULL);                        -- > Rs 2,00,000

CREATE TABLE risk_flags (
    id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    transfer_id      BIGINT NOT NULL REFERENCES transfers (id),
    rule_id          BIGINT NOT NULL REFERENCES risk_rules (id),
    action           TEXT   NOT NULL CHECK (action IN ('hold', 'flag')),
    details          JSONB  NOT NULL DEFAULT '{}',
    llm_label        TEXT   CHECK (llm_label IN ('likely_ok', 'review', 'likely_fraud')),
    llm_explanation  TEXT,
    llm_model        TEXT,
    explained_at     TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (transfer_id, rule_id)
);
-- Nightly job: flags raised in the last day that have no explanation yet.
CREATE INDEX risk_flags_unexplained_idx ON risk_flags (created_at) WHERE explained_at IS NULL;

-- Rule new_payee_large asks "has this wallet ever paid this payee?"; this index answers it
-- with an index-only probe instead of scanning the sender's history.
CREATE INDEX transfers_payee_pair_idx ON transfers (from_account_id, to_account_id)
    WHERE status = 'completed';
