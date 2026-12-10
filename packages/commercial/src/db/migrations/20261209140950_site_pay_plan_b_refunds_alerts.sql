-- order-dependency: 20261209140900_site_pay_plan_b_tables
-- 20261209140950_site_pay_plan_b_refunds_alerts.sql (commercial; OCV5-1172)
-- Step 1b of 6: creates Site Payment Plan B refund & patrol alert tables (5 & 10) and indexes (<8KB for full DDL audit visibility).
-- Does NOT touch hot table `credit_ledger`.
-- Rollback: db/rollbacks/20261209140950_site_pay_plan_b_refunds_alerts.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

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

-- Least-privilege runtime grants for ALL tables existing up through 140950 (covers both 140900
-- tables 1-4 if an earlier DB ran legacy 140900 with default DELETE, and 140950 tables 5 & 10).
DO $$
DECLARE
  t TEXT;
  tbls CONSTANT TEXT[] := ARRAY[
    'site_payment_configs',
    'site_payment_applications',
    'site_pay_daily_usage',
    'site_payment_orders',
    'site_pay_refunds',
    'site_pay_patrol_alerts'
  ];
BEGIN
  FOREACH t IN ARRAY tbls LOOP
    IF to_regclass('public.' || quote_ident(t)) IS NOT NULL THEN
      EXECUTE format('REVOKE DELETE, TRUNCATE ON TABLE %I FROM PUBLIC', t);
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openclaude_app') THEN
        EXECUTE format('REVOKE DELETE, TRUNCATE ON TABLE %I FROM openclaude_app', t);
        EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE %I TO openclaude_app', t);
        IF has_table_privilege('openclaude_app', t, 'DELETE')
           OR has_table_privilege('openclaude_app', t, 'TRUNCATE') THEN
          RAISE EXCEPTION '20261209140950 fail-loud: openclaude_app still holds DELETE/TRUNCATE on %', t;
        END IF;
      END IF;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openclaude_app')
     AND to_regclass('public.site_payment_orders_id_seq') IS NOT NULL THEN
    GRANT USAGE, SELECT ON SEQUENCE site_payment_orders_id_seq TO openclaude_app;
  END IF;
  IF to_regprocedure('public.fn_site_pay_install_dml_guards()') IS NOT NULL THEN
    PERFORM fn_site_pay_install_dml_guards();
  END IF;
  IF to_regprocedure('public.fn_site_pay_tighten_runtime_privileges(text)') IS NOT NULL THEN
    PERFORM fn_site_pay_tighten_runtime_privileges(NULL);
  END IF;
END $$;
