-- order-dependency: 20261209140900_site_pay_plan_b_tables
-- order-dependency: 20261209140855_pre_revoke_site_pay_public_privileges
-- order-dependency: 20261209140860_site_pay_install_dml_guards
-- 20261209140950_site_pay_plan_b_refunds_alerts.sql (commercial; OCV5-1172)
-- Step 1b of 6: creates Site Payment Plan B refund & patrol alert tables (5 & 10) and indexes (<8KB).
-- Rollback: db/rollbacks/20261209140950_site_pay_plan_b_refunds_alerts.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- compat: additive new table site_pay_refunds
CREATE TABLE IF NOT EXISTS site_pay_refunds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  refund_no TEXT NOT NULL UNIQUE,
  order_no TEXT NOT NULL REFERENCES site_payment_orders(order_no) ON DELETE RESTRICT,
  site_id UUID NOT NULL REFERENCES user_sites(id) ON DELETE RESTRICT,
  owner_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  provider TEXT NOT NULL CHECK (provider IN ('wechat_v3', 'hupijiao', 'dev_mock')),
  amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
  source_bucket TEXT NOT NULL CHECK (source_bucket IN ('frozen', 'available')),
  status TEXT NOT NULL DEFAULT 'refund_pending' CHECK (status IN ('refund_pending', 'refunded', 'failed')),
  dispatch_state TEXT NOT NULL DEFAULT 'unsent' CHECK (dispatch_state IN ('unsent', 'dispatched', 'confirmed')),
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

-- compat: partial unique index on new table site_pay_refunds
CREATE UNIQUE INDEX IF NOT EXISTS idx_site_pay_refunds_active_order
  ON site_pay_refunds (order_no)
  WHERE status IN ('refund_pending', 'refunded');

-- compat: partial unique index on new table site_pay_refunds
CREATE UNIQUE INDEX IF NOT EXISTS idx_site_pay_refunds_manual_receipt
  ON site_pay_refunds (manual_receipt_no)
  WHERE manual_receipt_no IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_site_pay_refunds_pending_poll
  ON site_pay_refunds (COALESCE(last_polled_at, created_at) ASC)
  WHERE status = 'refund_pending';

-- compat: additive new table site_pay_patrol_alerts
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

-- compat: fail-closed prerequisite guard check, least-privilege openclaude_app grants, and full PUBLIC/grant-option/auxiliary-role tightening
DO $$
DECLARE
  t TEXT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = to_regprocedure('public.fn_site_pay_install_dml_guards()') AND prosrc LIKE '%tgqual IS NULL%')
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = to_regprocedure('public.fn_site_pay_tighten_runtime_privileges(text)') AND prosrc LIKE '%left(rolname, 3)%') THEN
    RAISE EXCEPTION '20261209140950 fail-loud: upgraded guard helpers (20261209140855/140860) missing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openclaude_app') THEN
    FOREACH t IN ARRAY ARRAY[
      'site_payment_configs', 'site_payment_applications', 'site_pay_daily_usage',
      'site_payment_orders', 'site_pay_refunds', 'site_pay_patrol_alerts'
    ] LOOP
      IF to_regclass('public.' || quote_ident(t)) IS NOT NULL THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO openclaude_app', t);
      END IF;
    END LOOP;
    IF to_regclass('public.site_payment_orders_id_seq') IS NOT NULL THEN
      GRANT USAGE, SELECT ON SEQUENCE site_payment_orders_id_seq TO openclaude_app;
    END IF;
  END IF;
  PERFORM fn_site_pay_install_dml_guards();
  PERFORM fn_site_pay_tighten_runtime_privileges(NULL);
END $$;
