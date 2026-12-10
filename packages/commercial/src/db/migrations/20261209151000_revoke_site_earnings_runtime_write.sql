-- order-dependency: 20261209150004_orders_provider_order_unique_idx
-- 20261209151000_revoke_site_earnings_runtime_write.sql (commercial; OCV5-1172/OCV5-1183)
-- Forward-only privilege tightening for the append-only / balance-bearing site-pay money tables.
-- Runs on EVERY database, including ones that already recorded an earlier
-- 20261209141000_site_pay_plan_b (which granted DELETE/UPDATE on site_earnings_transfers and
-- DELETE on site_creator_accounts): a per-version skip of the earlier file cannot leave the
-- runtime role over-privileged, because this later version always executes.
-- - site_earnings_transfers.UNIQUE(user_id, idempotency_key) is the double-credit replay guard;
--   the runtime must not DELETE/TRUNCATE rows nor UPDATE ANY column (a column-level UPDATE on
--   user_id or idempotency_key via an inherited role would release the unique key and allow a
--   retried transfer to double-credit).
-- - site_creator_accounts holds available/frozen/withdrawing balances; deleting a row with a
--   positive balance makes getOrCreateCreatorAccount recreate it at zero (silent fund loss).
-- - orders/refunds/payouts/daily-usage rows are reconciliation and rate-limit evidence.
-- Idempotent; mutates no schema or rows (only GRANT/REVOKE plus read-only assertions).
DO $$
DECLARE
  t TEXT;
  r RECORD;
  protected CONSTANT TEXT[] := ARRAY[
    'site_pay_daily_usage',
    'site_payment_orders',
    'site_pay_refunds',
    'site_creator_accounts',
    'creator_payout_requests'
  ];
BEGIN
  FOR t IN SELECT unnest(protected) LOOP
    EXECUTE format('REVOKE DELETE, TRUNCATE ON TABLE %I FROM PUBLIC', t);
  END LOOP;
  REVOKE DELETE, UPDATE, TRUNCATE ON TABLE site_earnings_transfers FROM PUBLIC;
  FOR r IN
    SELECT attname FROM pg_attribute
     WHERE attrelid = 'site_earnings_transfers'::regclass
       AND attnum > 0 AND NOT attisdropped
  LOOP
    EXECUTE format('REVOKE UPDATE (%I) ON TABLE site_earnings_transfers FROM PUBLIC', r.attname);
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openclaude_app') THEN
    FOR t IN SELECT unnest(protected) LOOP
      EXECUTE format('REVOKE DELETE, TRUNCATE ON TABLE %I FROM PUBLIC, openclaude_app', t);
    END LOOP;

    REVOKE DELETE, UPDATE, TRUNCATE ON TABLE site_earnings_transfers FROM PUBLIC, openclaude_app;
    FOR r IN
      SELECT attname FROM pg_attribute
       WHERE attrelid = 'site_earnings_transfers'::regclass
         AND attnum > 0 AND NOT attisdropped
    LOOP
      EXECUTE format('REVOKE UPDATE (%I) ON TABLE site_earnings_transfers FROM PUBLIC, openclaude_app', r.attname);
    END LOOP;

    -- Assert the tightening actually took effect (has_table_privilege is inheritance-aware).
    FOR t IN SELECT unnest(protected) LOOP
      IF has_table_privilege('openclaude_app', t, 'DELETE')
         OR has_table_privilege('openclaude_app', t, 'TRUNCATE') THEN
        RAISE EXCEPTION '20261209151000 fail-loud: openclaude_app still holds DELETE/TRUNCATE on protected financial table %', t;
      END IF;
    END LOOP;
    IF has_table_privilege('openclaude_app','site_earnings_transfers','DELETE')
       OR has_table_privilege('openclaude_app','site_earnings_transfers','UPDATE')
       OR has_table_privilege('openclaude_app','site_earnings_transfers','TRUNCATE')
       OR has_any_column_privilege('openclaude_app','site_earnings_transfers','UPDATE') THEN
      RAISE EXCEPTION '20261209151000 fail-loud: openclaude_app still holds write-destructive privileges on append-only site_earnings_transfers';
    END IF;
  END IF;
END $$;
