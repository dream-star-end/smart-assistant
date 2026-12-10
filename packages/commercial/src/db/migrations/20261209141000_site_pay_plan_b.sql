-- order-dependency: 20261208160001_tape_payload_compression_and_tier
-- 20261209141000_site_pay_plan_b.sql (commercial; OCV5-1172)
-- Step 1 of 4: creates ONLY new Site Payment Plan B tables, indexes, append-only RULEs, and grants.
-- Does NOT touch hot table `credit_ledger` (see steps 2–4: 141001 add_check -> 141002 validate -> 141003 swap).
-- Rollback: db/rollbacks/20261209141000_site_pay_plan_b.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- 1. site_payment_configs
CREATE TABLE IF NOT EXISTS site_payment_configs (
  site_id UUID PRIMARY KEY REFERENCES user_sites(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  owner_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  payment_status TEXT NOT NULL DEFAULT 'none'
    CHECK (payment_status IN ('none', 'pending_review', 'approved', 'rejected', 're_review_required', 'suspended', 'revoked')),
  settlement_frozen BOOLEAN NOT NULL DEFAULT FALSE,
  frozen_reason TEXT,
  single_limit_cents BIGINT NOT NULL DEFAULT 20000 CHECK (single_limit_cents > 0),
  daily_limit_cents BIGINT NOT NULL DEFAULT 200000 CHECK (daily_limit_cents > 0),
  approved_application_id UUID,
  approved_content_sha256 TEXT,
  approved_server_api_sha256 TEXT,
  approved_content_summary TEXT,
  approved_script_sha256 TEXT,
  approved_purpose TEXT,
  approved_at TIMESTAMPTZ,
  last_patrol_at TIMESTAMPTZ,
  last_patrol_status TEXT,
  pending_re_review_revision BIGINT CHECK (pending_re_review_revision IS NULL OR pending_re_review_revision >= 0),
  pending_re_review_state TEXT CHECK (pending_re_review_state IS NULL OR pending_re_review_state IN ('publishing', 'ready')),
  re_review_attempts INTEGER NOT NULL DEFAULT 0 CHECK (re_review_attempts >= 0),
  re_review_last_error TEXT,
  retiring BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_site_payment_configs_owner
  ON site_payment_configs (owner_user_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_site_payment_configs_status_patrol
  ON site_payment_configs (payment_status, last_patrol_at ASC NULLS FIRST);

CREATE INDEX IF NOT EXISTS idx_site_payment_configs_pending_rereview
  ON site_payment_configs (updated_at ASC)
  WHERE pending_re_review_revision IS NOT NULL AND pending_re_review_state = 'ready';

CREATE INDEX IF NOT EXISTS idx_site_payment_configs_slug
  ON site_payment_configs (slug);

-- 2. site_payment_applications
CREATE TABLE IF NOT EXISTS site_payment_applications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES user_sites(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  owner_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  trigger_kind TEXT NOT NULL DEFAULT 'initial'
    CHECK (trigger_kind IN ('initial', 'resubmit', 'publish_diff')),
  business_summary TEXT NOT NULL,
  pricing_desc TEXT NOT NULL,
  refund_policy TEXT NOT NULL,
  contact_info TEXT NOT NULL,
  content_sha256 TEXT NOT NULL DEFAULT '',
  server_api_sha256 TEXT NOT NULL DEFAULT '',
  edge_revision BIGINT NOT NULL DEFAULT 0 CHECK (edge_revision >= 0),
  review_version INTEGER NOT NULL DEFAULT 1 CHECK (review_version >= 1),
  status TEXT NOT NULL DEFAULT 'ai_reviewing'
    CHECK (status IN ('ai_reviewing', 'pending_admin', 'approved', 'rejected', 'auto_renewed')),
  ai_model TEXT,
  ai_risk_level TEXT
    CHECK (ai_risk_level IS NULL OR ai_risk_level IN ('green', 'yellow', 'red', 'unavailable')),
  ai_recommendation TEXT
    CHECK (ai_recommendation IS NULL OR ai_recommendation IN ('approve', 'review', 'reject')),
  ai_summary TEXT,
  ai_findings JSONB NOT NULL DEFAULT '[]'::jsonb,
  ai_suggested_single_limit_cents BIGINT CHECK (ai_suggested_single_limit_cents IS NULL OR ai_suggested_single_limit_cents > 0),
  ai_suggested_daily_limit_cents BIGINT CHECK (ai_suggested_daily_limit_cents IS NULL OR ai_suggested_daily_limit_cents > 0),
  ai_reviewed_at TIMESTAMPTZ,
  admin_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  admin_decision TEXT,
  admin_note TEXT,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_site_payment_applications_site_created
  ON site_payment_applications (site_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_site_payment_applications_status_created
  ON site_payment_applications (status, created_at DESC);

-- 3. site_pay_daily_usage (atomic per-site, per-UTC-day limit reservation)
CREATE TABLE IF NOT EXISTS site_pay_daily_usage (
  site_id UUID NOT NULL REFERENCES user_sites(id) ON DELETE RESTRICT,
  biz_day DATE NOT NULL,
  reserved_cents BIGINT NOT NULL DEFAULT 0 CHECK (reserved_cents >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (site_id, biz_day)
);

-- 4. site_payment_orders
CREATE TABLE IF NOT EXISTS site_payment_orders (
  id BIGSERIAL PRIMARY KEY,
  order_no TEXT NOT NULL UNIQUE,
  site_id UUID NOT NULL REFERENCES user_sites(id) ON DELETE RESTRICT,
  slug TEXT NOT NULL,
  owner_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  buyer_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  buyer_sub TEXT,
  buyer_ip TEXT,
  sku TEXT NOT NULL DEFAULT 'default',
  title TEXT NOT NULL,
  amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
  provider TEXT NOT NULL CHECK (provider IN ('wechat_v3', 'hupijiao', 'dev_mock')),
  prepay_ref TEXT,
  provider_order TEXT,
  qrcode_url TEXT,
  h5_url TEXT,
  return_url TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  approved_content_sha256 TEXT,
  approved_server_api_sha256 TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'paid', 'expired', 'refund_pending', 'refunded', 'canceled')),
  earning_status TEXT NOT NULL DEFAULT 'none'
    CHECK (earning_status IN ('none', 'frozen', 'matured', 'refund_pending', 'refunded', 'disputed_frozen')),
  paid_at TIMESTAMPTZ,
  provider_paid_at TIMESTAMPTZ,
  mature_at TIMESTAMPTZ,
  matured_at TIMESTAMPTZ,
  refunded_at TIMESTAMPTZ,
  l1_event_seq INTEGER NOT NULL DEFAULT 0 CHECK (l1_event_seq >= 0),
  l1_checked_seq INTEGER NOT NULL DEFAULT 0 CHECK (l1_checked_seq >= 0),
  l1_checked_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  callback_payload JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_site_payment_orders_provider_order
  ON site_payment_orders (provider, provider_order)
  WHERE provider_order IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_site_payment_orders_site_created
  ON site_payment_orders (site_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_site_payment_orders_owner_status
  ON site_payment_orders (owner_user_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_site_payment_orders_pending_expires
  ON site_payment_orders (expires_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_site_payment_orders_frozen_mature
  ON site_payment_orders (mature_at)
  WHERE status = 'paid' AND earning_status = 'frozen';

CREATE INDEX IF NOT EXISTS idx_site_payment_orders_site_buyer_paid
  ON site_payment_orders (site_id, paid_at DESC)
  WHERE status = 'paid';

CREATE INDEX IF NOT EXISTS idx_site_payment_orders_l1_pending
  ON site_payment_orders (updated_at ASC)
  WHERE l1_event_seq > l1_checked_seq;

-- 5. site_pay_refunds (durable idempotent refund state machine with crash-safe dispatch tracking)
CREATE TABLE IF NOT EXISTS site_pay_refunds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  refund_no TEXT NOT NULL UNIQUE,
  order_no TEXT NOT NULL REFERENCES site_payment_orders(order_no) ON DELETE RESTRICT,
  site_id UUID NOT NULL REFERENCES user_sites(id) ON DELETE RESTRICT,
  owner_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  provider TEXT NOT NULL CHECK (provider IN ('wechat_v3', 'hupijiao', 'dev_mock')),
  amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
  source_bucket TEXT NOT NULL CHECK (source_bucket IN ('frozen', 'available')),
  status TEXT NOT NULL DEFAULT 'refund_pending'
    CHECK (status IN ('refund_pending', 'refunded', 'failed')),
  dispatch_state TEXT NOT NULL DEFAULT 'unsent'
    CHECK (dispatch_state IN ('unsent', 'dispatched', 'confirmed')),
  last_polled_at TIMESTAMPTZ,
  provider_refund_id TEXT,
  manual_receipt_no TEXT,
  reason TEXT NOT NULL,
  requested_by BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  confirmed_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  failure_reason TEXT,
  provider_payload JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_site_pay_refunds_active_order
  ON site_pay_refunds (order_no)
  WHERE status IN ('refund_pending', 'refunded');

CREATE UNIQUE INDEX IF NOT EXISTS idx_site_pay_refunds_manual_receipt
  ON site_pay_refunds (manual_receipt_no)
  WHERE manual_receipt_no IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_site_pay_refunds_pending_poll
  ON site_pay_refunds (COALESCE(last_polled_at, created_at) ASC)
  WHERE status = 'refund_pending';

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

-- 10. site_pay_patrol_alerts
CREATE TABLE IF NOT EXISTS site_pay_patrol_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id UUID NOT NULL REFERENCES user_sites(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  owner_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  source TEXT NOT NULL CHECK (source IN ('l1_realtime', 'l2_withdrawal', 'l3_periodic', 'publish_diff')),
  severity TEXT NOT NULL CHECK (severity IN ('info', 'warn', 'high', 'critical')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  title TEXT NOT NULL,
  plain_summary TEXT NOT NULL,
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  auto_action TEXT,
  resolved_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  resolution_note TEXT,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_site_pay_patrol_alerts_status_severity
  ON site_pay_patrol_alerts (status, severity, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_site_pay_patrol_alerts_site_status
  ON site_pay_patrol_alerts (site_id, status, created_at DESC);

-- 11. Grants for commercial runtime role
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openclaude_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      site_payment_configs,
      site_payment_applications,
      site_pay_daily_usage,
      site_payment_orders,
      site_pay_refunds,
      site_creator_accounts,
      site_earnings_transfers,
      creator_payout_requests,
      site_pay_patrol_alerts
      TO openclaude_app;
    GRANT SELECT, INSERT ON TABLE creator_earning_ledger TO openclaude_app;
    GRANT USAGE, SELECT ON SEQUENCE
      site_payment_orders_id_seq,
      creator_earning_ledger_id_seq
      TO openclaude_app;
  END IF;
END $$;
