-- order-dependency: 20261209141002_site_pay_credit_ledger_validate
-- 20261209141003_site_pay_credit_ledger_swap.sql (commercial; OCV5-1172)
-- Step 4 of 4: short metadata-only swap replacing legacy `credit_ledger_reason_check`
-- with already-validated `credit_ledger_reason_check_v2` (retains all 14 legacy reasons + adds 'site_earnings_transfer').
-- Rollback: db/rollbacks/20261209141003_site_pay_credit_ledger_swap.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- compat: read-only pg_constraint preflight verifying credit_ledger_reason_check_v2 is validated and enforces the exact 15 allowed reason values before dropping legacy credit_ledger_reason_check; mutates no schema or rows
DO $$
DECLARE
  v2_def TEXT;
  expected_def CONSTANT TEXT := $def$CHECK ((reason = ANY (ARRAY['topup'::text, 'chat'::text, 'agent_chat'::text, 'agent_subscription'::text, 'refund'::text, 'admin_adjust'::text, 'promotion'::text, 'minimax_media'::text, 'image_generation'::text, 'subscription'::text, 'subscription_expire'::text, 'pack'::text, 'muse_media'::text, 'media_studio'::text, 'site_earnings_transfer'::text])))$def$;
BEGIN
  SELECT pg_get_constraintdef(c.oid)
    INTO v2_def
    FROM pg_constraint c
   WHERE c.conrelid = 'credit_ledger'::regclass
     AND c.conname = 'credit_ledger_reason_check_v2'
     AND c.contype = 'c'
     AND c.convalidated;
  IF v2_def IS NULL THEN
    RAISE EXCEPTION '20261209141003 fail-loud: validated credit_ledger_reason_check_v2 missing on credit_ledger';
  END IF;
  IF v2_def IS DISTINCT FROM expected_def THEN
    RAISE EXCEPTION '20261209141003 fail-loud: credit_ledger_reason_check_v2 definition mismatch: %', v2_def;
  END IF;
END $$;

-- compat: drop legacy 14-reason credit_ledger_reason_check only after widened 15-reason credit_ledger_reason_check_v2 is validated and definition-verified; old binaries remain unaffected
ALTER TABLE credit_ledger DROP CONSTRAINT IF EXISTS credit_ledger_reason_check;
-- compat: metadata-only rename of validated credit_ledger_reason_check_v2 to canonical credit_ledger_reason_check
ALTER TABLE credit_ledger RENAME CONSTRAINT credit_ledger_reason_check_v2 TO credit_ledger_reason_check;
