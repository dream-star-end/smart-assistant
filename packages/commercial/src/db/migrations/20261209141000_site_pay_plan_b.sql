-- order-dependency: 20261209140950_site_pay_plan_b_refunds_alerts
-- order-dependency: 20261209140858_pre_scope_site_pay_role_cutover
-- order-dependency: 20261209140860_site_pay_install_dml_guards
-- 20261209141000_site_pay_plan_b.sql (OCV5-1172): tables 6-9 (<8KB, single-statement atomic DO block).
-- compat: single-statement atomic pre-DDL SHA-256 helper check, additive site-pay tables 6-9, and least-privilege grants
DO $$
DECLARE
  t TEXT;
BEGIN
  SET LOCAL lock_timeout = '5s';
  SET LOCAL statement_timeout = '60s';
  IF (SELECT COUNT(*) FROM pg_proc WHERE NOT prosecdef AND (oid, encode(sha256(convert_to(prosrc, 'UTF8')), 'hex')) IN ((to_regprocedure('public.fn_site_pay_install_dml_guards()'), '0f7f00187925e309a8052467446ca9ee98e04c0388b495b5ee881c73b85f8ba0'), (to_regprocedure('public.fn_site_pay_tighten_runtime_privileges(text)'), 'f0d18cdd5f13a7ed460ab0a168edb3a76db8adbf6b8819ce646bb3b73c50e745'), (to_regprocedure('public.fn_site_pay_provision_or_cutover_app_role(text,boolean)'), 'd7e1d1d059ac85703ae91bf580b93382b1dbbe74211dd30b2a3e4768d6a99625'))) <> 3 THEN
    RAISE EXCEPTION '20261209141000 fail-loud: upgraded guard helpers (20261209140855/140858/140860) missing';
  END IF;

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

  CREATE TABLE IF NOT EXISTS creator_earning_ledger (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    site_id UUID,
    kind TEXT NOT NULL CHECK (kind IN (
      'order_paid_freeze', 't3_mature', 'order_refund', 'refund_reserve', 'refund_failed_release',
      'dispute_freeze', 'dispute_unfreeze', 'transfer_to_credits', 'withdrawal_reserve',
      'withdrawal_settled', 'withdrawal_rejected_return', 'withdrawal_risk_frozen'
    )),
    delta_frozen_cents BIGINT NOT NULL DEFAULT 0,
    delta_available_cents BIGINT NOT NULL DEFAULT 0,
    delta_withdrawing_cents BIGINT NOT NULL DEFAULT 0,
    delta_risk_frozen_cents BIGINT NOT NULL DEFAULT 0,
    balance_frozen_after BIGINT NOT NULL CHECK (balance_frozen_after >= 0),
    balance_available_after BIGINT NOT NULL CHECK (balance_available_after >= 0),
    ref_type TEXT, ref_id TEXT, memo TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_creator_earning_ledger_user_id ON creator_earning_ledger (user_id, id DESC);
  CREATE INDEX IF NOT EXISTS idx_creator_earning_ledger_ref ON creator_earning_ledger (ref_type, ref_id) WHERE ref_id IS NOT NULL;
  CREATE OR REPLACE RULE cel_no_update AS ON UPDATE TO creator_earning_ledger DO INSTEAD NOTHING;
  CREATE OR REPLACE RULE cel_no_delete AS ON DELETE TO creator_earning_ledger DO INSTEAD NOTHING;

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
  CREATE INDEX IF NOT EXISTS idx_site_earnings_transfers_user_created ON site_earnings_transfers (user_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS creator_payout_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    request_no TEXT NOT NULL UNIQUE,
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    gross_cents BIGINT NOT NULL CHECK (gross_cents >= 10000),
    fee_bps INTEGER NOT NULL DEFAULT 1500 CHECK (fee_bps >= 0 AND fee_bps <= 5000),
    fee_cents BIGINT NOT NULL CHECK (fee_cents >= 0),
    net_cents BIGINT NOT NULL CHECK (net_cents > 0 AND fee_cents + net_cents = gross_cents),
    payee_type TEXT NOT NULL CHECK (payee_type IN ('wechat', 'alipay', 'bank_personal', 'bank_corporate')),
    payee_name TEXT NOT NULL, payee_account TEXT NOT NULL, payee_bank_name TEXT,
    payee_name_changed BOOLEAN NOT NULL DEFAULT FALSE,
    creator_note TEXT,
    review_version INTEGER NOT NULL DEFAULT 1 CHECK (review_version >= 1),
    status TEXT NOT NULL DEFAULT 'ai_reviewing'
      CHECK (status IN ('ai_reviewing', 'pending_admin', 'paying', 'reconciling', 'settled', 'rejected', 'frozen')),
    claimed_by_admin_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
    claimed_at TIMESTAMPTZ, claim_expires_at TIMESTAMPTZ, payout_idempotency_key TEXT, ai_model TEXT,
    ai_risk_level TEXT CHECK (ai_risk_level IS NULL OR ai_risk_level IN ('green', 'yellow', 'red', 'unavailable')),
    ai_recommendation TEXT CHECK (ai_recommendation IS NULL OR ai_recommendation IN ('approve', 'review', 'block')),
    ai_summary TEXT,
    ai_findings JSONB NOT NULL DEFAULT '[]'::jsonb,
    ai_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    ai_reviewed_at TIMESTAMPTZ,
    admin_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
    admin_decision TEXT, admin_note TEXT, payout_reference TEXT, decided_at TIMESTAMPTZ, settled_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_creator_payout_one_inflight ON creator_payout_requests (user_id) WHERE status IN ('ai_reviewing', 'pending_admin', 'paying', 'reconciling');
  CREATE UNIQUE INDEX IF NOT EXISTS idx_creator_payout_unique_ref ON creator_payout_requests (payout_reference) WHERE payout_reference IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_creator_payout_requests_user_created ON creator_payout_requests (user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_creator_payout_requests_status_created ON creator_payout_requests (status, created_at DESC);

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openclaude_app') THEN
    FOREACH t IN ARRAY ARRAY[
      'site_payment_configs', 'site_payment_applications', 'site_pay_daily_usage',
      'site_payment_orders', 'site_pay_refunds', 'site_creator_accounts',
      'creator_payout_requests', 'site_pay_patrol_alerts'
    ] LOOP
      IF to_regclass('public.' || quote_ident(t)) IS NOT NULL THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO openclaude_app', t);
      END IF;
    END LOOP;
    GRANT SELECT, INSERT ON TABLE creator_earning_ledger, site_earnings_transfers TO openclaude_app;
    GRANT USAGE, SELECT ON SEQUENCE site_payment_orders_id_seq, creator_earning_ledger_id_seq TO openclaude_app;
  END IF;
  PERFORM fn_site_pay_install_dml_guards();
  PERFORM fn_site_pay_tighten_runtime_privileges(NULL);
END $$;
