-- order-dependency: 20261209140950_site_pay_plan_b_refunds_alerts
-- 20261209141000_site_pay_plan_b.sql (commercial; OCV5-1172)
-- Step 1c of 6: creates Site Payment Plan B creator account/ledger/transfer/payout tables (6-9), append-only RULEs, and least-privilege grants (<7KB for full DDL audit visibility).
-- Does NOT touch hot table `credit_ledger` (see steps 2–4: 141001 add_check -> 141002 validate -> 141003 swap).
-- Rollback: db/rollbacks/20261209141000_site_pay_plan_b.sql (then 140950, then 140900).

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- 6. site_creator_accounts
CREATE TABLE IF NOT EXISTS site_creator_accounts (
  user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
  frozen_cents BIGINT NOT NULL DEFAULT 0 CHECK (frozen_cents >= 0),
  available_cents BIGINT NOT NULL DEFAULT 0 CHECK (available_cents >= 0),
  withdrawing_cents BIGINT NOT NULL DEFAULT 0 CHECK (withdrawing_cents >= 0),
  risk_frozen_cents BIGINT NOT NULL DEFAULT 0 CHECK (risk_frozen_cents >= 0),
  withdrawn_cents BIGINT NOT NULL DEFAULT 0 CHECK (withdrawn_cents >= 0),
  transferred_to_credits_cents BIGINT NOT NULL DEFAULT 0 CHECK (transferred_to_credits_cents >= 0),
  last_verified_payee_name TEXT,
  last_verified_payee_account TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. creator_earning_ledger (append-only)
CREATE TABLE IF NOT EXISTS creator_earning_ledger (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  site_id UUID,
  kind TEXT NOT NULL CHECK (kind IN (
    'order_paid_freeze',
    't3_mature',
    'order_refund',
    'refund_reserve',
    'refund_failed_release',
    'dispute_freeze',
    'dispute_unfreeze',
    'transfer_to_credits',
    'withdrawal_reserve',
    'withdrawal_settled',
    'withdrawal_rejected_return',
    'withdrawal_risk_frozen'
  )),
  delta_frozen_cents BIGINT NOT NULL DEFAULT 0,
  delta_available_cents BIGINT NOT NULL DEFAULT 0,
  delta_withdrawing_cents BIGINT NOT NULL DEFAULT 0,
  delta_risk_frozen_cents BIGINT NOT NULL DEFAULT 0,
  balance_frozen_after BIGINT NOT NULL CHECK (balance_frozen_after >= 0),
  balance_available_after BIGINT NOT NULL CHECK (balance_available_after >= 0),
  ref_type TEXT,
  ref_id TEXT,
  memo TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_creator_earning_ledger_user_id
  ON creator_earning_ledger (user_id, id DESC);

CREATE INDEX IF NOT EXISTS idx_creator_earning_ledger_ref
  ON creator_earning_ledger (ref_type, ref_id)
  WHERE ref_id IS NOT NULL;

CREATE OR REPLACE RULE cel_no_update AS ON UPDATE TO creator_earning_ledger DO INSTEAD NOTHING;
CREATE OR REPLACE RULE cel_no_delete AS ON DELETE TO creator_earning_ledger DO INSTEAD NOTHING;

-- 8. site_earnings_transfers (idempotent Pool B -> Pool A credit transfers)
CREATE TABLE IF NOT EXISTS site_earnings_transfers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  idempotency_key TEXT NOT NULL,
  amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
  credits_added BIGINT NOT NULL CHECK (credits_added = amount_cents),
  credit_ledger_id BIGINT NOT NULL REFERENCES credit_ledger(id) ON DELETE RESTRICT,
  wallet_balance_after BIGINT NOT NULL CHECK (wallet_balance_after >= 0),
  memo TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_site_earnings_transfers_user_created
  ON site_earnings_transfers (user_id, created_at DESC);

-- 9. creator_payout_requests (with reconciling state for expired offline payout claims)
CREATE TABLE IF NOT EXISTS creator_payout_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_no TEXT NOT NULL UNIQUE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  gross_cents BIGINT NOT NULL CHECK (gross_cents >= 10000),
  fee_bps INTEGER NOT NULL DEFAULT 1500 CHECK (fee_bps >= 0 AND fee_bps <= 5000),
  fee_cents BIGINT NOT NULL CHECK (fee_cents >= 0),
  net_cents BIGINT NOT NULL CHECK (net_cents > 0 AND fee_cents + net_cents = gross_cents),
  payee_type TEXT NOT NULL CHECK (payee_type IN ('wechat', 'alipay', 'bank_personal', 'bank_corporate')),
  payee_name TEXT NOT NULL,
  payee_account TEXT NOT NULL,
  payee_bank_name TEXT,
  payee_name_changed BOOLEAN NOT NULL DEFAULT FALSE,
  creator_note TEXT,
  review_version INTEGER NOT NULL DEFAULT 1 CHECK (review_version >= 1),
  status TEXT NOT NULL DEFAULT 'ai_reviewing'
    CHECK (status IN ('ai_reviewing', 'pending_admin', 'paying', 'reconciling', 'settled', 'rejected', 'frozen')),
  claimed_by_admin_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  claimed_at TIMESTAMPTZ,
  claim_expires_at TIMESTAMPTZ,
  payout_idempotency_key TEXT,
  ai_model TEXT,
  ai_risk_level TEXT
    CHECK (ai_risk_level IS NULL OR ai_risk_level IN ('green', 'yellow', 'red', 'unavailable')),
  ai_recommendation TEXT
    CHECK (ai_recommendation IS NULL OR ai_recommendation IN ('approve', 'review', 'block')),
  ai_summary TEXT,
  ai_findings JSONB NOT NULL DEFAULT '[]'::jsonb,
  ai_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  ai_reviewed_at TIMESTAMPTZ,
  admin_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  admin_decision TEXT,
  admin_note TEXT,
  payout_reference TEXT,
  decided_at TIMESTAMPTZ,
  settled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_creator_payout_one_inflight
  ON creator_payout_requests (user_id)
  WHERE status IN ('ai_reviewing', 'pending_admin', 'paying', 'reconciling');

CREATE UNIQUE INDEX IF NOT EXISTS idx_creator_payout_unique_ref
  ON creator_payout_requests (payout_reference)
  WHERE payout_reference IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_creator_payout_requests_user_created
  ON creator_payout_requests (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_creator_payout_requests_status_created
  ON creator_payout_requests (status, created_at DESC);

-- 11. Grants for commercial runtime role
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openclaude_app') THEN
    -- site_earnings_transfers carries the UNIQUE(user_id, idempotency_key) replay guard and is
    -- append-only: NEVER grant DELETE/UPDATE to the runtime role, or a retried transfer could be
    -- deleted and re-inserted to double-credit. Mirror creator_earning_ledger (SELECT, INSERT only).
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      site_payment_configs,
      site_payment_applications,
      site_pay_daily_usage,
      site_payment_orders,
      site_pay_refunds,
      creator_payout_requests,
      site_pay_patrol_alerts
      TO openclaude_app;
    -- site_creator_accounts stores user balances: the runtime may UPDATE them but must never
    -- DELETE a row (getOrCreateCreatorAccount would recreate it at zero -> silent fund loss).
    GRANT SELECT, INSERT, UPDATE ON TABLE site_creator_accounts TO openclaude_app;
    -- Idempotent across re-runs: a prior version of this migration granted DELETE/UPDATE on
    -- site_earnings_transfers. Explicitly revoke so re-applying on an already-migrated DB cannot
    -- leave the runtime role able to delete a transfer row and release UNIQUE(user_id,idempotency_key).
    REVOKE DELETE, UPDATE, TRUNCATE ON TABLE site_earnings_transfers FROM openclaude_app;
    GRANT SELECT, INSERT ON TABLE creator_earning_ledger, site_earnings_transfers TO openclaude_app;
    IF has_table_privilege('openclaude_app','site_earnings_transfers','DELETE')
       OR has_table_privilege('openclaude_app','site_earnings_transfers','UPDATE')
       OR has_table_privilege('openclaude_app','site_earnings_transfers','TRUNCATE') THEN
      RAISE EXCEPTION '20261209141000 fail-loud: openclaude_app still holds destructive privileges on append-only site_earnings_transfers';
    END IF;
    GRANT USAGE, SELECT ON SEQUENCE
      site_payment_orders_id_seq,
      creator_earning_ledger_id_seq
      TO openclaude_app;
  END IF;
END $$;
