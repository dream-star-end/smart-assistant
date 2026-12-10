-- order-dependency: 20261208160001_tape_payload_compression_and_tier
-- 20261209140900 (OCV5-1172): core tables 1-4.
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

CREATE INDEX IF NOT EXISTS idx_site_payment_configs_owner ON site_payment_configs (owner_user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_site_payment_configs_status_patrol ON site_payment_configs (payment_status, last_patrol_at ASC NULLS FIRST);
CREATE INDEX IF NOT EXISTS idx_site_payment_configs_pending_rereview ON site_payment_configs (updated_at ASC) WHERE pending_re_review_revision IS NOT NULL AND pending_re_review_state = 'ready';
CREATE INDEX IF NOT EXISTS idx_site_payment_configs_slug ON site_payment_configs (slug);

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

CREATE INDEX IF NOT EXISTS idx_site_payment_applications_site_created ON site_payment_applications (site_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_site_payment_applications_status_created ON site_payment_applications (status, created_at DESC);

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

CREATE UNIQUE INDEX IF NOT EXISTS idx_site_payment_orders_provider_order ON site_payment_orders (provider, provider_order) WHERE provider_order IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_site_payment_orders_site_created ON site_payment_orders (site_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_site_payment_orders_owner_status ON site_payment_orders (owner_user_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_site_payment_orders_pending_expires ON site_payment_orders (expires_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_site_payment_orders_frozen_mature ON site_payment_orders (mature_at) WHERE status = 'paid' AND earning_status = 'frozen';
CREATE INDEX IF NOT EXISTS idx_site_payment_orders_site_buyer_paid ON site_payment_orders (site_id, paid_at DESC) WHERE status = 'paid';
CREATE INDEX IF NOT EXISTS idx_site_payment_orders_l1_pending ON site_payment_orders (updated_at ASC) WHERE l1_event_seq > l1_checked_seq;
DO $$
DECLARE t TEXT; has_app BOOLEAN := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openclaude_app');
BEGIN
  FOREACH t IN ARRAY ARRAY['site_payment_configs','site_payment_applications','site_pay_daily_usage','site_payment_orders'] LOOP
    EXECUTE format('REVOKE DELETE, TRUNCATE ON TABLE %I FROM PUBLIC', t);
    IF has_app THEN
      EXECUTE format('REVOKE DELETE, TRUNCATE ON TABLE %I FROM openclaude_app; GRANT SELECT, INSERT, UPDATE ON TABLE %I TO openclaude_app', t, t);
      IF has_table_privilege('openclaude_app', t, 'DELETE') OR has_table_privilege('openclaude_app', t, 'TRUNCATE') THEN RAISE EXCEPTION '140900: DELETE/TRUNCATE on %', t; END IF;
    END IF;
  END LOOP;
  IF has_app THEN GRANT USAGE, SELECT ON SEQUENCE site_payment_orders_id_seq TO openclaude_app; END IF;
  IF to_regprocedure('public.fn_site_pay_install_dml_guards()') IS NOT NULL THEN PERFORM fn_site_pay_install_dml_guards(); END IF;
  IF to_regprocedure('public.fn_site_pay_tighten_runtime_privileges(text)') IS NOT NULL THEN PERFORM fn_site_pay_tighten_runtime_privileges(NULL); END IF;
END $$;
