-- order-dependency: 20261209140855_pre_revoke_site_pay_public_privileges
-- 20261209140860_site_pay_install_dml_guards.sql (commercial; OCV5-1172/OCV5-1183/OCV5-1185)
-- Isolated from 20261209140850/140855 ACL revocation so that even if an existing table holds
-- long-running DML locks causing CREATE TRIGGER (SHARE ROW EXCLUSIVE) to hit lock_timeout,
-- 140850/140855's low-lock ACL revocations have ALREADY committed independently.
-- Avoids unconditional DROP TRIGGER IF EXISTS (which takes ACCESS EXCLUSIVE even when absent).
-- Rollback: db/rollbacks/20261209140860_site_pay_install_dml_guards.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- compat: additive row-level DML guard trigger function blocking runtime DELETE on financial tables and UPDATE on append-only ledgers
CREATE OR REPLACE FUNCTION fn_site_pay_forbid_destructive_dml() RETURNS TRIGGER
  LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'site-pay protected table % forbids runtime %', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END $$;

-- compat: revokes PUBLIC EXECUTE on trigger function
REVOKE ALL ON FUNCTION fn_site_pay_forbid_destructive_dml() FROM PUBLIC;

-- compat: additive idempotent trigger installer that only touches tables missing an exact enabled BEFORE ROW guard trigger
CREATE OR REPLACE FUNCTION fn_site_pay_install_dml_guards() RETURNS VOID
  LANGUAGE plpgsql
AS $$
DECLARE
  t TEXT;
  v_oid OID;
  v_fn_oid OID := 'public.fn_site_pay_forbid_destructive_dml()'::regprocedure;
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
    v_oid := to_regclass('public.' || quote_ident(t));
    IF v_oid IS NOT NULL THEN
      IF EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgrelid = v_oid
           AND tgname = 'trg_site_pay_no_truncate_stmt'
           AND NOT tgisinternal
      ) THEN
        EXECUTE format('DROP TRIGGER trg_site_pay_no_truncate_stmt ON public.%I', t);
      END IF;

      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgrelid = v_oid
           AND tgname = 'trg_site_pay_no_delete_row'
           AND NOT tgisinternal
           AND tgfoid = v_fn_oid
           AND tgenabled IN ('O', 'A')
           AND tgtype = 11
           AND tgqual IS NULL
           AND tgattr = ''::int2vector
           AND tgnargs = 0
      ) THEN
        IF EXISTS (
          SELECT 1 FROM pg_trigger
           WHERE tgrelid = v_oid AND tgname = 'trg_site_pay_no_delete_row' AND NOT tgisinternal
        ) THEN
          EXECUTE format('DROP TRIGGER trg_site_pay_no_delete_row ON public.%I', t);
        END IF;
        EXECUTE format(
          'CREATE TRIGGER trg_site_pay_no_delete_row BEFORE DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION fn_site_pay_forbid_destructive_dml()',
          t
        );
      END IF;
    END IF;
  END LOOP;

  FOREACH t IN ARRAY app_only_tbls LOOP
    v_oid := to_regclass('public.' || quote_ident(t));
    IF v_oid IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgrelid = v_oid
           AND tgname = 'trg_site_pay_no_update_row'
           AND NOT tgisinternal
           AND tgfoid = v_fn_oid
           AND tgenabled IN ('O', 'A')
           AND tgtype = 19
           AND tgqual IS NULL
           AND tgattr = ''::int2vector
           AND tgnargs = 0
      ) THEN
        IF EXISTS (
          SELECT 1 FROM pg_trigger
           WHERE tgrelid = v_oid AND tgname = 'trg_site_pay_no_update_row' AND NOT tgisinternal
        ) THEN
          EXECUTE format('DROP TRIGGER trg_site_pay_no_update_row ON public.%I', t);
        END IF;
        EXECUTE format(
          'CREATE TRIGGER trg_site_pay_no_update_row BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION fn_site_pay_forbid_destructive_dml()',
          t
        );
      END IF;
    END IF;
  END LOOP;
END $$;

-- compat: revokes PUBLIC EXECUTE on admin trigger installer
REVOKE ALL ON FUNCTION fn_site_pay_install_dml_guards() FROM PUBLIC;

SELECT fn_site_pay_install_dml_guards();
SELECT fn_site_pay_tighten_runtime_privileges(NULL);
