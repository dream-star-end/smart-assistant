-- order-dependency: 20261209151000_revoke_site_earnings_runtime_write
-- 20261210034000_revoke_site_pay_balance_runtime_delete.sql (commercial; OCV5-1172/OCV5-1183)
-- Dedicated forward-only migration version so databases that already recorded an earlier
-- revision of 20261209141000_site_pay_plan_b and 20261209151000_revoke_site_earnings_runtime_write
-- still execute REVOKE DELETE, TRUNCATE and fail-loud privilege assertions on all
-- balance-bearing and financial-evidence site-pay tables.
-- - site_creator_accounts holds available/frozen/withdrawing balances; deleting a positive-balance
--   row would let getOrCreateCreatorAccount recreate it at zero (silent fund loss).
-- - site_payment_orders, site_pay_refunds, creator_payout_requests, and site_pay_daily_usage
--   are reconciliation and rate-limit evidence tables.
-- - site_earnings_transfers is append-only (UNIQUE(user_id, idempotency_key) double-credit guard).
-- Idempotent; mutates no schema or rows (only REVOKE plus read-only assertions).
DO $$
DECLARE
  r RECORD;
BEGIN
  REVOKE DELETE, TRUNCATE ON TABLE
    site_creator_accounts,
    site_payment_orders,
    site_pay_refunds,
    creator_payout_requests,
    site_pay_daily_usage
    FROM PUBLIC;
  REVOKE DELETE, UPDATE, TRUNCATE ON TABLE site_earnings_transfers FROM PUBLIC;
  FOR r IN
    SELECT attname FROM pg_attribute
     WHERE attrelid = 'site_earnings_transfers'::regclass
       AND attnum > 0 AND NOT attisdropped
  LOOP
    EXECUTE format('REVOKE UPDATE (%I) ON TABLE site_earnings_transfers FROM PUBLIC', r.attname);
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openclaude_app') THEN
    REVOKE DELETE, TRUNCATE ON TABLE
      site_creator_accounts,
      site_payment_orders,
      site_pay_refunds,
      creator_payout_requests,
      site_pay_daily_usage
      FROM PUBLIC, openclaude_app;

    REVOKE DELETE, UPDATE, TRUNCATE ON TABLE site_earnings_transfers
      FROM PUBLIC, openclaude_app;
    FOR r IN
      SELECT attname FROM pg_attribute
       WHERE attrelid = 'site_earnings_transfers'::regclass
         AND attnum > 0 AND NOT attisdropped
    LOOP
      EXECUTE format('REVOKE UPDATE (%I) ON TABLE site_earnings_transfers FROM PUBLIC, openclaude_app', r.attname);
    END LOOP;

    -- Fail-loud inheritance-aware privilege assertions (covers direct, role-inherited, and PUBLIC grants).
    IF has_table_privilege('openclaude_app', 'site_creator_accounts', 'DELETE')
       OR has_table_privilege('openclaude_app', 'site_creator_accounts', 'TRUNCATE') THEN
      RAISE EXCEPTION '20261210034000 fail-loud: openclaude_app still holds DELETE/TRUNCATE on site_creator_accounts';
    END IF;
    IF has_table_privilege('openclaude_app', 'site_payment_orders', 'DELETE')
       OR has_table_privilege('openclaude_app', 'site_payment_orders', 'TRUNCATE') THEN
      RAISE EXCEPTION '20261210034000 fail-loud: openclaude_app still holds DELETE/TRUNCATE on site_payment_orders';
    END IF;
    IF has_table_privilege('openclaude_app', 'site_pay_refunds', 'DELETE')
       OR has_table_privilege('openclaude_app', 'site_pay_refunds', 'TRUNCATE') THEN
      RAISE EXCEPTION '20261210034000 fail-loud: openclaude_app still holds DELETE/TRUNCATE on site_pay_refunds';
    END IF;
    IF has_table_privilege('openclaude_app', 'creator_payout_requests', 'DELETE')
       OR has_table_privilege('openclaude_app', 'creator_payout_requests', 'TRUNCATE') THEN
      RAISE EXCEPTION '20261210034000 fail-loud: openclaude_app still holds DELETE/TRUNCATE on creator_payout_requests';
    END IF;
    IF has_table_privilege('openclaude_app', 'site_pay_daily_usage', 'DELETE')
       OR has_table_privilege('openclaude_app', 'site_pay_daily_usage', 'TRUNCATE') THEN
      RAISE EXCEPTION '20261210034000 fail-loud: openclaude_app still holds DELETE/TRUNCATE on site_pay_daily_usage';
    END IF;
    IF has_table_privilege('openclaude_app', 'site_earnings_transfers', 'DELETE')
       OR has_table_privilege('openclaude_app', 'site_earnings_transfers', 'UPDATE')
       OR has_table_privilege('openclaude_app', 'site_earnings_transfers', 'TRUNCATE')
       OR has_any_column_privilege('openclaude_app', 'site_earnings_transfers', 'UPDATE') THEN
      RAISE EXCEPTION '20261210034000 fail-loud: openclaude_app still holds write-destructive privileges on site_earnings_transfers';
    END IF;
  END IF;
END $$;
