-- order-dependency: 20261209140850_pre_revoke_site_pay_runtime_delete
-- 20261209140860_site_pay_install_dml_guards.sql (commercial; OCV5-1172/OCV5-1183/OCV5-1185)
-- Isolated from 20261209140850 ACL revocation so that even if an existing table holds long-running
-- DML locks causing CREATE TRIGGER (SHARE ROW EXCLUSIVE) to hit lock_timeout, 20261209140850's
-- low-lock ACL REVOKE on PUBLIC and openclaude_app has ALREADY committed independently.
-- Rollback: db/rollbacks/20261209140860_site_pay_install_dml_guards.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE OR REPLACE FUNCTION fn_site_pay_forbid_destructive_dml() RETURNS TRIGGER
  LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'site-pay protected table % forbids runtime %', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END $$;

REVOKE ALL ON FUNCTION fn_site_pay_forbid_destructive_dml() FROM PUBLIC;

CREATE OR REPLACE FUNCTION fn_site_pay_install_dml_guards() RETURNS VOID
  LANGUAGE plpgsql
AS $$
DECLARE
  t TEXT;
  no_del_tbls CONSTANT TEXT[] := ARRAY[
    'site_pay_daily_usage',
    'site_payment_orders',
    'site_pay_refunds',
    'site_creator_accounts',
    'creator_earning_ledger',
    'site_earnings_transfers',
    'creator_payout_requests'
  ];
  app_only_tbls CONSTANT TEXT[] := ARRAY[
    'creator_earning_ledger',
    'site_earnings_transfers'
  ];
BEGIN
  FOREACH t IN ARRAY no_del_tbls LOOP
    IF to_regclass('public.' || quote_ident(t)) IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgrelid = to_regclass('public.' || quote_ident(t))
           AND tgname = 'trg_site_pay_no_delete_row'
           AND NOT tgisinternal
      ) THEN
        EXECUTE format(
          'CREATE TRIGGER trg_site_pay_no_delete_row BEFORE DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION fn_site_pay_forbid_destructive_dml()',
          t
        );
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgrelid = to_regclass('public.' || quote_ident(t))
           AND tgname = 'trg_site_pay_no_truncate_stmt'
           AND NOT tgisinternal
      ) THEN
        EXECUTE format(
          'CREATE TRIGGER trg_site_pay_no_truncate_stmt BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION fn_site_pay_forbid_destructive_dml()',
          t
        );
      END IF;
    END IF;
  END LOOP;

  FOREACH t IN ARRAY app_only_tbls LOOP
    IF to_regclass('public.' || quote_ident(t)) IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgrelid = to_regclass('public.' || quote_ident(t))
           AND tgname = 'trg_site_pay_no_update_row'
           AND NOT tgisinternal
      ) THEN
        EXECUTE format(
          'CREATE TRIGGER trg_site_pay_no_update_row BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION fn_site_pay_forbid_destructive_dml()',
          t
        );
      END IF;
    END IF;
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION fn_site_pay_install_dml_guards() FROM PUBLIC;

SELECT fn_site_pay_install_dml_guards();
